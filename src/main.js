import { ApiPromise, WsProvider } from '@polkadot/api';
import { web3Accounts, web3Enable, web3FromSource } from '@polkadot/extension-dapp';
import { decodeAddress } from '@polkadot/util-crypto';
import { u8aToHex } from '@polkadot/util';

// ---- config ---------------------------------------------------------------
const split = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);
const CORETIME_RPC = split(
  import.meta.env.VITE_CORETIME_RPC ||
    'wss://polkadot-coretime-rpc.polkadot.io,wss://coretime-polkadot-rpc.dwellir.com,wss://sys.ibp.network/coretime-polkadot',
);
const ASSET_HUB_RPC = split(
  import.meta.env.VITE_ASSET_HUB_RPC ||
    'wss://polkadot-asset-hub-rpc.polkadot.io,wss://asset-hub-polkadot-rpc.dwellir.com,wss://sys.ibp.network/asset-hub-polkadot',
);
const APP_NAME = 'Robonomics Coretime Renewal';
const PARA_ID = 3388;
const CORETIME_PARA_ID = 1005;
const SS58 = 0;
const DECIMALS = 10;
const RELAY_BLOCK_SECS = 6;
const TIMESLICE_RELAY_BLOCKS = 80; // pallet broker TimeslicePeriod on Polkadot
// Default payer used by the Robonomics team; preselected if present in the extension.
const DEFAULT_PAYER = '16B19Z7QXCTau5m6WFCPBMh9FwsvKtu9c79G71LupPudVPFR';
const SUBSCAN = 'https://coretime-polkadot.subscan.io';
const AH_SUBSCAN = 'https://assethub-polkadot.subscan.io';
const DOT = 10n ** BigInt(DECIMALS);
const TOPUP_MARGIN = DOT / 10n; // 0.1 DOT on top of the shortfall
const STATUS_REFRESH_MS = 60_000;

// ---- dom ------------------------------------------------------------------
const $ = (id) => document.getElementById(id);
const el = {
  status: $('status'),
  sale: $('sale'),
  verdict: $('verdict'),
  facts: $('facts'),
  connectBtn: $('connectBtn'),
  form: $('form'),
  account: $('account'),
  balances: $('balances'),
  topup: $('topup'),
  topupInfo: $('topupInfo'),
  topupAmount: $('topupAmount'),
  topupFee: $('topupFee'),
  topupBtn: $('topupBtn'),
  renewInfo: $('renewInfo'),
  renewBtn: $('renewBtn'),
  pjsLink: $('pjsLink'),
  log: $('log'),
};

// ---- state ----------------------------------------------------------------
let ct; // Coretime chain api
let ah; // Asset Hub api
let ctEd = 0n;
let ahEd = 0n;
let analysis = null; // result of analyse()
let accounts = [];
let ctFree = null; // bigint | null (unknown)
let ahFree = null;
let renewFee = 0n;
let teleportFee = 0n;
let unsubs = [];
let busy = false;
let topupTouched = false; // user edited the top-up amount by hand

// ---- helpers --------------------------------------------------------------
function setStatus(text, kind = '') {
  el.status.textContent = text;
  el.status.className = `status ${kind}`;
}

function hint(node, text, kind = '') {
  node.textContent = text;
  node.className = `hint ${kind}`;
}

function log(html) {
  el.log.hidden = false;
  const time = new Date().toLocaleTimeString();
  el.log.innerHTML += `[${time}] ${html}\n`;
  el.log.scrollTop = el.log.scrollHeight;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/** "12.5" -> 125000000000n. Returns null on invalid input. */
function parseAmount(str) {
  const s = str.trim().replace(',', '.');
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const [int, frac = ''] = s.split('.');
  if (frac.length > DECIMALS) return null;
  return BigInt(int) * DOT + BigInt(frac.padEnd(DECIMALS, '0') || '0');
}

function fmt(planck, maxFrac = 4) {
  const neg = planck < 0n;
  const v = neg ? -planck : planck;
  const int = v / DOT;
  const frac = (v % DOT).toString().padStart(DECIMALS, '0').slice(0, maxFrac).replace(/0+$/, '');
  return `${neg ? '-' : ''}${int.toLocaleString('en-US')}${frac ? '.' + frac : ''}`;
}

/** Plain decimal string for an <input> (no thousands separators), rounded up to 4 decimals. */
function toInput(planck) {
  const step = DOT / 10_000n;
  const v = ((planck + step - 1n) / step) * step;
  return fmt(v).replace(/,/g, '');
}

/** Relay-block delta -> "in 6.3 d · 20 Dec 2026, 21:42 (2026-12-20 19:42 UTC)". */
function when(deltaBlocks) {
  const secs = deltaBlocks * RELAY_BLOCK_SECS;
  const date = new Date(Date.now() + secs * 1000);
  const abs = Math.abs(secs);
  const rel = abs >= 86400 ? `${(abs / 86400).toFixed(1)} d` : abs >= 3600 ? `${(abs / 3600).toFixed(1)} h` : `${Math.round(abs / 60)} min`;
  const local = date.toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  const utc = date.toISOString().slice(0, 16).replace('T', ' ');
  return `${secs >= 0 ? 'in' : ''} ${rel}${secs < 0 ? ' ago' : ''} · ${local} (${utc} UTC)`.trim();
}

function dispatchErrorText(api, dispatchError) {
  if (!dispatchError.isModule) return dispatchError.toString();
  const d = api.registry.findMetaError(dispatchError.asModule);
  return `${d.section}.${d.name}: ${d.docs.join(' ')}`;
}

function selectedAccount() {
  return accounts.find((a) => a.address === el.account.value);
}

// ---- chain state (ported from coretime-renew/renew.mjs) --------------------
const isOurs = (assignments) => assignments.some((a) => a.assignment?.task === PARA_ID);

async function gather() {
  const [status, config, saleOpt, relayBlock] = await Promise.all([
    ct.query.broker.status(),
    ct.query.broker.configuration(),
    ct.query.broker.saleInfo(),
    ct.query.parachainSystem.lastRelayChainBlockNumber(),
  ]);
  if (saleOpt.isNone) throw new Error('broker.saleInfo is empty: no sale is running');

  const renewals = [];
  for (const [key, val] of await ct.query.broker.potentialRenewals.entries()) {
    if (val.isNone) continue;
    const rec = val.unwrap().toJSON();
    const complete = rec.completion?.complete;
    if (complete && isOurs(complete)) {
      const id = key.args[0];
      renewals.push({ core: id.core.toNumber(), when: id.when.toNumber(), price: BigInt(rec.price) });
    }
  }

  const workplan = [];
  for (const [key, val] of await ct.query.broker.workplan.entries()) {
    if (val.isSome && isOurs(val.unwrap().toJSON())) {
      const [w, core] = key.args[0];
      workplan.push({ when: w.toNumber(), core: core.toNumber() });
    }
  }

  return {
    timeslice: status.toJSON().lastTimeslice,
    advanceNotice: config.toJSON().advanceNotice,
    interludeLength: config.toJSON().interludeLength,
    sale: saleOpt.unwrap().toJSON(),
    relayBlock: relayBlock.toNumber(),
    renewals,
    workplan,
  };
}

/** code: 0 = current sale paid, 1 = renewal due now, 2 = no potential renewal. */
function analyse(s) {
  const { sale } = s;
  const now = s.relayBlock;
  // The sale rotates (renewal window closes) when timeslice + advanceNotice reaches regionBegin.
  const rotationRelay = (sale.regionBegin - s.advanceNotice) * TIMESLICE_RELAY_BLOCKS;
  const base = { s, now, rotationRelay };

  const due = s.renewals.find((r) => r.when === sale.regionBegin);
  if (due) return { ...base, code: 1, renewal: due, interludeEnd: sale.saleStart, inInterlude: now < sale.saleStart };
  const next = s.renewals.find((r) => r.when === sale.regionEnd);
  if (next) return { ...base, code: 0, renewal: next, interludeEnd: rotationRelay + s.interludeLength };
  return { ...base, code: 2 };
}

function renderSale() {
  const a = analysis;
  const { s, now } = a;
  const facts = [
    ['Current sale', `region ${s.sale.regionBegin}–${s.sale.regionEnd} (timeslices), cores sold ${s.sale.coresSold}/${s.sale.coresOffered}`],
    ['Relay block', `${now}, timeslice ${s.timeslice}`],
    ['Workplan for 3388', s.workplan.map((w) => `core ${w.core} from ${w.when}`).join(', ') || 'none'],
    ['Potential renewals', s.renewals.map((r) => `core ${r.core} for region ${r.when}, ${fmt(r.price)} DOT`).join('; ') || 'none'],
  ];

  if (a.code === 1) {
    el.verdict.className = 'verdict due';
    el.verdict.textContent = a.inInterlude
      ? `Renewal is due now: core ${a.renewal.core}, ${fmt(a.renewal.price)} DOT. Interlude is running, the best time to renew.`
      : `Renewal is due now: core ${a.renewal.core}, ${fmt(a.renewal.price)} DOT. Interlude is over, cores may sell out: renew immediately.`;
    facts.push(['Interlude ends', when(a.interludeEnd - now)]);
    facts.push(['Deadline (sale rotation)', when(a.rotationRelay - now)]);
  } else if (a.code === 0) {
    el.verdict.className = 'verdict ok';
    el.verdict.textContent = `OK: the current sale is already paid. Next renewal: core ${a.renewal.core}, ${fmt(a.renewal.price)} DOT.`;
    facts.push(['Next window opens', when(a.rotationRelay - now)]);
    facts.push(['Next interlude ends', when(a.interludeEnd - now)]);
  } else {
    el.verdict.className = 'verdict err';
    el.verdict.textContent =
      'No potential renewal found for ParaId 3388. The renewal right may be lost: a core then has to be bought with broker.purchase and assigned with broker.assign.';
    facts.push(['Sale rotation', when(a.rotationRelay - now)]);
  }

  el.facts.innerHTML = facts.map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`).join('');
  el.sale.hidden = false;
}

async function refreshSale() {
  try {
    analysis = analyse(await gather());
    renderSale();
    setStatus(`Coretime chain: ${ct.runtimeChain} connected.`, 'ok');
    await updateFees();
  } catch (e) {
    setStatus(`Cannot read sale state: ${e.message}`, 'err');
  }
}

// ---- transactions ---------------------------------------------------------
const renewTx = () => ct.tx.broker.renew(analysis.renewal.core);

function teleportTx(amount, address) {
  const id = u8aToHex(decodeAddress(address));
  return ah.tx.polkadotXcm.limitedTeleportAssets(
    { V5: { parents: 1, interior: { X1: [{ Parachain: CORETIME_PARA_ID }] } } },
    { V5: { parents: 0, interior: { X1: [{ AccountId32: { network: null, id } }] } } },
    { V5: [{ id: { parents: 1, interior: 'Here' }, fun: { Fungible: amount } }] },
    0,
    'Unlimited',
  );
}

async function updateFees() {
  const acc = selectedAccount();
  if (!acc || !analysis) return render();
  try {
    if (analysis.renewal) {
      renewFee = (await renewTx().paymentInfo(acc.address)).partialFee.toBigInt();
      const hex = renewTx().method.toHex();
      el.pjsLink.href = `https://polkadot.js.org/apps/?rpc=${encodeURIComponent(CORETIME_RPC[0])}#/extrinsics/decode/${hex}`;
      el.pjsLink.hidden = false;
    }
    if (ah) teleportFee = (await teleportTx(DOT, acc.address).paymentInfo(acc.address)).partialFee.toBigInt();
  } catch (e) {
    console.warn('fee estimate failed', e);
  }
  render();
}

/** DOT the payer must hold on the Coretime chain to renew and stay alive. */
function needOnCoretime() {
  return analysis?.renewal ? analysis.renewal.price + renewFee * 2n + ctEd : 0n;
}

// ---- render form state ------------------------------------------------------
function render() {
  const acc = selectedAccount();
  if (!acc) return;
  const unknown = (v) => (v === null ? '…' : `${fmt(v)} DOT`);
  hint(el.balances, `Coretime chain: ${unknown(ctFree)} · Asset Hub: ${unknown(ahFree)}`);

  const a = analysis;
  const need = needOnCoretime();
  const short = ctFree !== null && a?.renewal ? need - ctFree : 0n;

  // top-up block
  el.topup.hidden = !(a?.renewal && short > 0n);
  if (!el.topup.hidden) {
    hint(el.topupInfo, `Renewal needs ≈ ${fmt(need)} DOT on the Coretime chain (price + fee + existential deposit); this account has ${fmt(ctFree)}. Missing ${fmt(short)} DOT.`, 'err');
    if (!topupTouched) el.topupAmount.value = toInput(short + TOPUP_MARGIN);
  }
  const amount = parseAmount(el.topupAmount.value);
  let topupOk = !busy && !!ah && ahFree !== null && amount !== null && amount > 0n;
  if (amount !== null && amount > 0n && ahFree !== null) {
    if (amount + teleportFee * 2n + ahEd > ahFree) {
      hint(el.topupFee, `Not enough DOT on Asset Hub: need ${fmt(amount + teleportFee * 2n + ahEd)} incl. fee and existential deposit, have ${fmt(ahFree)}.`, 'err');
      topupOk = false;
    } else {
      hint(el.topupFee, `Asset Hub fee ≈ ${fmt(teleportFee, 6)} DOT; a small Coretime chain execution fee is taken from the amount.`);
    }
  } else if (el.topupAmount.value.trim() && amount === null) {
    hint(el.topupFee, 'Invalid amount', 'err');
  }
  el.topupBtn.disabled = !topupOk;

  // renew block
  let renewOk = false;
  if (!a) {
    hint(el.renewInfo, '');
  } else if (a.code === 1) {
    if (ctFree !== null && short > 0n) {
      hint(el.renewInfo, 'Top up the Coretime chain balance first.', 'err');
    } else {
      renewOk = !busy && ctFree !== null;
      hint(el.renewInfo, `broker.renew(${a.renewal.core}): ${fmt(a.renewal.price)} DOT + fee ≈ ${fmt(renewFee, 6)} DOT.`);
    }
  } else if (a.code === 0) {
    hint(el.renewInfo, 'Nothing to renew now: the current sale is paid. Come back when the next window opens.', 'ok');
  } else {
    hint(el.renewInfo, 'broker.renew is not possible: no potential renewal.', 'err');
  }
  el.renewBtn.disabled = !renewOk;
}

// ---- balances ---------------------------------------------------------------
async function watchBalances() {
  unsubs.forEach((u) => u());
  unsubs = [];
  const acc = selectedAccount();
  if (!acc) return;
  ctFree = null;
  ahFree = null;
  topupTouched = false;
  render();
  unsubs.push(
    await ct.query.system.account(acc.address, (info) => {
      ctFree = info.data.free.toBigInt();
      render();
    }),
  );
  if (ah) {
    unsubs.push(
      await ah.query.system.account(acc.address, (info) => {
        ahFree = info.data.free.toBigInt();
        render();
      }),
    );
  }
  updateFees();
}

// ---- connect extension ------------------------------------------------------
async function connectExtension() {
  el.connectBtn.disabled = true;
  try {
    const exts = await web3Enable(APP_NAME);
    if (!exts.length) {
      setStatus('No extension found or access denied. Install Polkadot.js (or Talisman/SubWallet) and allow this site.', 'err');
      el.connectBtn.disabled = false;
      return;
    }
    accounts = (await web3Accounts({ ss58Format: SS58 })).filter((a) => a.type !== 'ethereum');
    if (!accounts.length) {
      setStatus('Extension connected, but it has no Substrate accounts.', 'err');
      el.connectBtn.disabled = false;
      return;
    }
    el.account.innerHTML = accounts
      .map((a) => `<option value="${a.address}">${escapeHtml(a.meta.name || 'account')} — ${a.address}</option>`)
      .join('');
    if (accounts.some((a) => a.address === DEFAULT_PAYER)) el.account.value = DEFAULT_PAYER;
    el.form.hidden = false;
    el.connectBtn.hidden = true;
    setStatus(`Connected: ${exts.map((e) => e.name).join(', ')}.`, 'ok');
    await watchBalances();
  } catch (e) {
    setStatus(`Extension error: ${e.message}`, 'err');
    el.connectBtn.disabled = false;
  }
}

/** Sign and send; resolves with { ok, hash, blockHash, events } once in block. */
async function submit(api, tx, acc, label) {
  const injector = await web3FromSource(acc.meta.source);
  return new Promise((resolve, reject) => {
    tx.signAndSend(acc.address, { signer: injector.signer }, (res) => {
      const { status, dispatchError, txHash, events } = res;
      if (status.isReady) log(`${label}: submitted, waiting for inclusion…`);
      if (status.isInBlock) {
        if (dispatchError) {
          log(`<span class="err">${label} failed: ${escapeHtml(dispatchErrorText(api, dispatchError))}</span>`);
          resolve({ ok: false, hash: txHash.toHex(), events });
        } else {
          resolve({ ok: true, hash: txHash.toHex(), events });
        }
      }
      if (status.isDropped || status.isInvalid || status.isUsurped) {
        log(`<span class="err">${label}: transaction ${escapeHtml(status.type)}</span>`);
        resolve({ ok: false });
      }
    }).catch(reject);
  });
}

// ---- teleport ---------------------------------------------------------------
async function teleport() {
  const acc = selectedAccount();
  const amount = parseAmount(el.topupAmount.value);
  if (!acc || !amount) return;
  busy = true;
  render();
  try {
    const tx = teleportTx(amount, acc.address);
    // Dry-run first: catches a wrong XCM or insufficient funds before signing.
    const dry = await ah.call.dryRunApi.dryRunCall({ system: { Signed: acc.address } }, tx.method.toHex(), 5);
    const r = dry.isOk ? dry.asOk : null;
    if (!r || r.executionResult.isErr) {
      const err = r ? dispatchErrorText(ah, r.executionResult.asErr.error) : dry.asErr.toString();
      log(`<span class="err">Teleport dry-run failed: ${escapeHtml(err)}</span>`);
      return;
    }
    const before = ctFree ?? 0n;
    log(`Teleporting ${escapeHtml(fmt(amount, 10))} DOT from Asset Hub to the Coretime chain…`);
    const res = await submit(ah, tx, acc, 'Teleport');
    if (!res.ok) return;
    log(`In block on Asset Hub: <a href="${AH_SUBSCAN}/extrinsic/${res.hash}" target="_blank" rel="noopener">${res.hash.slice(0, 18)}…</a>`);
    await trackArrival(acc.address, before);
    topupTouched = false;
    el.topupAmount.value = '';
  } catch (e) {
    log(`<span class="err">${escapeHtml(e.message)}</span>`);
  } finally {
    busy = false;
    render();
  }
}

function trackArrival(address, before) {
  log('Waiting for DOT to arrive on the Coretime chain…');
  return new Promise(async (resolve) => {
    let done = false;
    let unsub = () => {};
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      unsub();
      log('<span class="err">No deposit seen on the Coretime chain after 3 min. Check the account on Subscan.</span>');
      resolve();
    }, 180_000);
    unsub = await ct.query.system.account(address, (info) => {
      const now = info.data.free.toBigInt();
      if (done || now <= before) return;
      done = true;
      clearTimeout(timer);
      unsub();
      log(`<span class="ok">Arrived on the Coretime chain: +${escapeHtml(fmt(now - before, 6))} DOT (balance ${escapeHtml(fmt(now))} DOT).</span>`);
      resolve();
    });
  });
}

// ---- renew ------------------------------------------------------------------
async function renew(ev) {
  ev.preventDefault();
  const acc = selectedAccount();
  if (!acc || analysis?.code !== 1) return;
  busy = true;
  render();
  try {
    // Re-read the state right before signing: the core index can change.
    analysis = analyse(await gather());
    renderSale();
    if (analysis.code !== 1) {
      log('<span class="err">Renewal is no longer due (state changed). Nothing sent.</span>');
      return;
    }
    const { core, price } = analysis.renewal;
    log(`Renewing: broker.renew(${core}), ${escapeHtml(fmt(price))} DOT, payer ${escapeHtml(acc.address)}…`);
    const res = await submit(ct, renewTx(), acc, 'Renew');
    if (!res.ok) return;
    const renewed = res.events.find(({ event }) => ct.events.broker.Renewed.is(event));
    const link = `<a href="${SUBSCAN}/extrinsic/${res.hash}" target="_blank" rel="noopener">${res.hash.slice(0, 18)}…</a>`;
    if (renewed) {
      const d = renewed.event.data.toJSON();
      log(`<span class="ok">Renewed: ${escapeHtml(JSON.stringify(d))}</span>`);
      log(`Extrinsic: ${link}`);
    } else {
      log(`<span class="err">Included, but no broker.Renewed event found. Check manually: ${link}</span>`);
    }
    await refreshSale();
  } catch (e) {
    log(`<span class="err">${escapeHtml(e.message)}</span>`);
  } finally {
    busy = false;
    render();
  }
}

// ---- init -----------------------------------------------------------------
async function init() {
  try {
    ct = await ApiPromise.create({ provider: new WsProvider(CORETIME_RPC), noInitWarn: true });
    ctEd = ct.consts.balances.existentialDeposit.toBigInt();
  } catch (e) {
    setStatus(`Cannot connect to the Coretime chain: ${e.message}`, 'err');
    return;
  }
  await refreshSale();
  el.connectBtn.disabled = false;
  setInterval(() => !busy && refreshSale(), STATUS_REFRESH_MS);

  // Asset Hub is only needed for top-ups; don't block the page on it.
  ApiPromise.create({ provider: new WsProvider(ASSET_HUB_RPC), noInitWarn: true })
    .then((api) => {
      ah = api;
      ahEd = ah.consts.balances.existentialDeposit.toBigInt();
      if (selectedAccount()) watchBalances();
    })
    .catch((e) => log(`<span class="err">Cannot connect to Asset Hub: ${escapeHtml(e.message)}</span>`));
}

el.connectBtn.addEventListener('click', connectExtension);
el.account.addEventListener('change', watchBalances);
el.topupAmount.addEventListener('input', () => {
  topupTouched = true;
  render();
});
el.topupBtn.addEventListener('click', teleport);
el.form.addEventListener('submit', renew);

init();
