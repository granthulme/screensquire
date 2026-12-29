import { ANNOTATE_CSS, annotateImage, applyRedactionsToImage, mapRedactions } from './annotate.js';
import { canShareScreen, crop, grab, isSharing, record, share, toImage, toThumb } from './capture.js';
import { collect, componentName, focusedBox, formatSourceHint, getProblems, latestProblemId, onNavigation, onProblem, startRecording, verifyElementPath } from './context.js';
import { applyHunkEdit, extractHunkForEdit, hunkNewSideText } from './diff.js';
import { copyControl, copyText, h, icon, plural, wordmark } from './dom.js';
import { LAYOUT_CSS, attachPanelLayout, effectiveDimensions, viewport } from './layout.js';
import { executeMcpTool, pageInfo } from './mcp.js';
import { PICKER_CSS, deepElementAt, isOnScreen, pickElement } from './picker.js';
import { ACTIONS, DEFAULT_MCP, DEFAULT_PREFS, ENTER_KEYS, MCP_MODES, MCP_TOOLS, PANEL_MODES, THEMES, cleanPrefs, comboOf, enterCombo, isUsable, keyLabels, resolveEffectiveMcp } from './prefs.js';
import { redactText, scrubRedactedContext } from './redact.js';
import { formatSourceLocation } from './stack.js';
import { MAX_ATTACH_GROUPS, TRIAGE_CSS, buildTriageContextEntry, buildTriagePrompt, createProblemStore, createTriage, problemSignature } from './triage.js';
import {
  VERIFY_CSS, VERIFY_SETTLE_MS, VERIFY_THROTTLE_MS, buildVerifyErrorPrompt, createSeenSignatureTracker, createVerifyBar, createVerifyStore, openCompare,
  pickPrimaryTarget, planElementScroll, resolveElementPath, restoreScrollPositions, scrollByOffset, scrollableAncestors, snapshotScrollPositions,
  translateAndClampRegion, updateVerifyBar, wasBoxClipped,
} from './verify.js';

const script = document.querySelector('script[src*="widget.js"][type=module]');
const companion = script?.dataset.companion !== undefined;
const BASE = new URL('.', import.meta.url);
const KEY = 'screensquire';
const MAC = /mac|iphone|ipad/i.test(navigator.userAgentData?.platform ?? navigator.platform);
if (!companion) startRecording({ ignorePrefix: BASE.href });

const load = (store, name) => {
  try {
    return store.getItem(`${KEY}:${name}`);
  } catch {
    return null;
  }
};
const keep = (store, name, value) => {
  try {
    if (value == null) store.removeItem(`${KEY}:${name}`);
    else store.setItem(`${KEY}:${name}`, value);
  } catch {
    // private mode: lasts until reload
  }
};

const CSS_TEXT = `
:host{all:initial}
*{box-sizing:border-box;font:inherit;color:inherit;letter-spacing:normal}
[hidden]{display:none!important}
.root{--bg:#0f141e;--line:#26354d;--soft:#172030;--deep:#090c13;--text:#e9f4ff;--dim:#8ba2be;--act:#22e5ff;--act2:#5cf0ff;--onact:#04151c;--link:#3ce8ff;--glow:#c061ff;--bad:#ff5c8a;--onbad:#1f040c;--add:#3ee8a5;--del:#ff6b93;--wm-glow:1;
  font:14px/1.45 system-ui,sans-serif;color:var(--text);color-scheme:dark;text-align:left}
.root[data-theme=light]{--bg:#f8fbff;--line:#c5d6e8;--soft:#e7f0f9;--deep:#edf3fa;--text:#0f172a;--dim:#4b617a;--act:#007791;--act2:#005f75;--onact:#ffffff;--link:#006d85;--glow:#8b3dff;--bad:#c81e4b;--onbad:#ffffff;--add:#0f7443;--del:#be1b45;--wm-glow:0;color-scheme:light}
button{background:none;border:0;padding:0;cursor:pointer;border-radius:6px}
button:hover:not(:disabled){background:var(--soft)}button:disabled{opacity:.4;cursor:default}
:focus-visible{outline:2px solid var(--link);outline-offset:1px}
svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;display:block}
.fab{position:fixed;width:56px;height:56px;border-radius:50%;border:2px solid var(--act);background:var(--deep);
  box-shadow:0 0 0 2px var(--deep),0 6px 20px #000b,0 0 16px color-mix(in srgb,var(--act) 38%,transparent);z-index:2147483646;touch-action:none;user-select:none;cursor:grab;transition:transform .15s ease,box-shadow .15s ease}
.fab:hover:not(.drag){background:var(--deep);transform:scale(1.06);box-shadow:0 0 0 2px var(--deep),0 8px 24px #000c,0 0 20px color-mix(in srgb,var(--act) 58%,transparent)}
.fab.drag{cursor:grabbing;transition:none}.fab.busy{outline:2px solid var(--glow);outline-offset:3px}.fab img{width:100%;height:100%;border-radius:50%;object-fit:cover;display:block;pointer-events:none}
.root:not(.full)[data-x=left] :is(.panel,.rec){right:auto;left:var(--gap)}
.root:not(.full)[data-y=top] :is(.panel,.rec){bottom:auto;top:var(--gap)}
.root{--gap:16px;--w:390px;--h:600px;--bx:2px;--radius:12px}
.panel{position:fixed;right:var(--gap);bottom:var(--gap);height:var(--h);background:var(--bg);
  border:1px solid color-mix(in srgb,var(--act) 45%,var(--line));border-radius:var(--radius);display:flex;box-shadow:0 16px 48px #000c,0 0 0 1px color-mix(in srgb,var(--act) 22%,transparent);z-index:2147483646;overflow:visible}
.panel-body{position:relative;display:flex;flex:1;min-width:0;min-height:0;overflow:hidden;border-radius:calc(var(--radius) - 1px)}
.chat{position:relative;display:flex;flex-direction:column;width:calc(var(--w) - var(--bx));min-width:0}.full .chat{flex:1}
.hist{position:absolute;inset:0;z-index:3;background:var(--bg);visibility:hidden;display:flex;justify-content:flex-end;overflow:hidden}.hist.open{visibility:visible}
.hist>div{flex:none;width:100%;display:flex;flex-direction:column}
.hist header{min-height:36px;padding:4px 8px 4px 14px;background:var(--deep);justify-content:space-between}.hist header .ic{width:28px;height:28px}.hist h2{margin:0;font-size:13px;font-weight:600}
.hist input{margin:8px;background:var(--soft);border:1px solid var(--line);border-radius:8px;padding:6px 10px;font-size:16px;min-width:0}.hist input::placeholder{color:var(--dim)}
@media(min-width:481px){.hist input{font-size:13px}}
.past{flex:1;overflow:auto;padding:0 8px 8px;overscroll-behavior:contain}
.past h3{margin:0;padding:10px 8px 4px;font-size:12px;font-weight:500;color:var(--dim)}.past p{margin:24px 8px;text-align:center;font-size:13px;color:var(--dim)}
.item{display:flex;align-items:center;gap:2px;min-height:50px;border-radius:8px;padding-right:4px}.item:hover,.item.now{background:var(--soft)}
.item>.go{flex:1;min-width:0;padding:6px 4px 6px 8px;text-align:left;font-size:13px}
.item span{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.item span+span{font-size:12px;color:var(--dim)}.item span.live{color:var(--link)}
.item .ic{color:var(--dim)}.item .ic svg{width:16px;height:16px}.item .ic:hover{color:var(--text);background:var(--line)}
.item.gone{padding-left:8px;justify-content:space-between;font-size:13px;color:var(--dim)}.item.gone button{padding:6px 8px;color:var(--link)}
@media(prefers-reduced-motion:reduce){.hist,.fab{transition:none!important}}
.full .panel{inset:0;width:auto;height:auto;max-width:760px;margin:0 auto;border-width:0 1px;--radius:0px;border-radius:0;box-shadow:none}.full .panel-body{border-radius:0}
header{min-height:47px;display:flex;align-items:center;gap:4px;padding:8px;border-bottom:1px solid var(--line)}
.chat>header{min-height:0;padding:0;gap:0;border-bottom:0;flex-direction:column;align-items:stretch}
.brandbar{min-height:36px;display:flex;align-items:center;gap:6px;padding:4px 6px 4px 6px;background:var(--deep);border-bottom:1px solid var(--line)}
.brandbar .ic{width:28px;height:28px;color:var(--dim)}.brandbar .ic:hover:not(:disabled){color:var(--text)}
.brandbar .side[aria-expanded=true]{color:var(--link);background:var(--soft)}
.win-actions{margin-left:auto;display:flex;align-items:center;gap:2px}
.ctrl{min-height:44px;display:flex;align-items:center;gap:4px;padding:7px 8px;border-bottom:1px solid var(--line)}
.wm,.wm span{letter-spacing:-0.03em}
.wm{display:inline-flex;align-items:baseline;font-weight:700;line-height:1;user-select:none;flex:none}
.wm-vis{display:inline-flex;align-items:baseline}
.wm-screen{color:var(--text)}
.wm-squire{position:relative;display:inline-flex;align-items:baseline}
.wm-grad{background:linear-gradient(90deg,var(--act) 0%,color-mix(in srgb,var(--act) 48%,var(--glow)) 52%,var(--glow) 100%);-webkit-background-clip:text;background-clip:text;color:transparent}
.wm-i{position:relative;display:inline-block}
.wm svg{stroke:none;stroke-width:0;overflow:visible;pointer-events:none}
.wm-star{position:absolute;left:50%;top:-0.08em;transform:translate(-50%,-18%);width:0.44em;height:0.44em;filter:drop-shadow(0 0 calc(0.14em * var(--wm-glow)) color-mix(in srgb,var(--act) 85%,transparent))}
.wm-star path,.wm-dot{fill:var(--act)}
.wm-beam{position:absolute;left:-0.28em;right:-0.14em;bottom:-0.34em;width:calc(100% + 0.42em);height:auto}
.wm-beam-glow{filter:drop-shadow(0 0 calc(0.14em * var(--wm-glow)) color-mix(in srgb,var(--act) 80%,transparent))}
.wm-s0,.wm-s1,.wm-s3{stop-color:var(--act)}.wm-s2{stop-color:var(--glow)}
.wm-bar{font-size:16px;transform:translateY(-1px)}
.wm-hero{font-size:28px;padding-bottom:12px}
.picks{display:flex;gap:4px;flex:1;min-width:0}
select{min-width:0;flex:1 1 0;background:var(--soft);border:1px solid var(--line);border-radius:6px;padding:4px;font-size:12px;height:30px;text-overflow:ellipsis}
.ic{width:30px;height:30px;display:grid;place-items:center;flex:none}
.repo{display:flex;gap:6px;padding:6px 8px;border-bottom:1px solid var(--line)}
.repo .btn{display:flex;align-items:center;gap:5px;white-space:nowrap}
.files{flex:1;overflow:auto;border:1px solid var(--line);border-radius:8px;padding:4px 8px;margin:0}
.files label{display:flex;gap:8px;align-items:baseline;padding:4px 0;font-size:13px;overflow-wrap:anywhere;cursor:pointer}
.files input{accent-color:var(--act);flex:none}.files span{color:var(--dim);margin-left:auto;flex:none}
.sheet input:not([type=checkbox]){background:var(--soft);border:1px solid var(--line);border-radius:6px;padding:8px;font-size:16px;width:100%}
.sheet p{margin:0}.sheet .btn.main{padding:8px 10px}
.log{flex:1;overflow:auto;padding:12px;display:flex;flex-direction:column;gap:10px;overscroll-behavior:contain}
.log>*{overflow-wrap:anywhere;flex:none}
.empty{color:var(--dim);margin:auto;text-align:center;max-width:280px;display:flex;flex-direction:column;align-items:center;gap:10px}
.empty p{margin:0}.empty .hints{margin-top:4px}
.user{align-self:flex-end;background:var(--soft);border:1px solid color-mix(in srgb,var(--glow) 30%,var(--line));border-radius:10px;padding:8px 10px;max-width:88%;white-space:pre-wrap}
.thumbs{display:flex;gap:6px;flex-wrap:wrap}.thumbs img{height:64px;max-width:140px;object-fit:cover;border-radius:4px;border:1px solid var(--line);display:block}
.agent p{margin:0 0 8px}.agent p:last-child{margin:0}
pre{background:var(--deep);border:1px solid var(--line);border-radius:6px;padding:8px;margin:0 0 8px;overflow:auto;font:12px/1.45 ui-monospace,monospace;white-space:pre-wrap;max-height:260px}
code{font:12.5px ui-monospace,monospace;background:var(--soft);padding:1px 4px;border-radius:4px}
a{color:var(--link)}
.tool,.thought,.plan,.notice{color:var(--dim);font-size:13px}
.tool b{font-weight:500;color:var(--text)}.tool.failed b,.error{color:var(--bad)}.error{white-space:pre-wrap}
.thought summary{cursor:pointer}.thought div{white-space:pre-wrap;padding-top:4px}
.ask{border:1px solid var(--link);border-radius:8px;padding:10px}.ask.done{border-color:var(--line);color:var(--dim)}
.ask strong{font-weight:600;display:block;margin-bottom:6px}
.row{display:flex;gap:6px;flex-wrap:wrap}
.btn{border:1px solid var(--line);padding:5px 10px;font-size:13px}.btn.main{background:var(--act);border-color:var(--act);color:var(--onact)}.btn.main:hover:not(:disabled){background:var(--act2)}
footer{border-top:1px solid var(--line);padding:8px;display:flex;flex-direction:column;gap:8px}
.chips{display:flex;gap:8px;flex-wrap:wrap;max-height:130px;overflow:auto}
.chip{position:relative;border:1px solid var(--line);border-radius:6px;overflow:hidden}
.chip>button:first-child{display:block;border-radius:0}.chip img{height:52px;min-width:52px;max-width:130px;object-fit:cover;display:block}
.chip span{display:block;font-size:11px;color:var(--dim);padding:2px 20px 2px 6px}
.chip .x{position:absolute;right:0;bottom:0;width:20px;height:20px;display:grid;place-items:center}.chip .x svg{width:12px;height:12px}
.chip .x.mark{right:20px}.chip.can-mark span{padding-right:42px}.chip.can-mark img{min-width:100%}
.chip.can-mark .marked{position:absolute;left:3px;top:3px;padding:0 5px;border-radius:4px;background:var(--bg);color:var(--link);font-size:10px}
.chip.can-mark .noted{position:absolute;right:3px;top:3px;padding:0 5px;border-radius:4px;background:var(--bg);color:var(--link);font-size:10px}
textarea{width:100%;resize:none;background:var(--soft);border:1px solid var(--line);border-radius:8px;padding:8px;min-height:58px;max-height:160px;field-sizing:content;font-size:16px}
@media(min-width:481px){textarea{font-size:14px}}
textarea::placeholder{color:var(--dim)}
.bar{display:flex;flex-wrap:wrap;gap:2px;align-items:center}
.bar .tool-btn{display:flex;align-items:center;gap:3px;padding:5px 3px;font-size:12.5px}.bar .tool-btn svg{width:16px;height:16px}
.bar .mic-btn{margin-left:auto;margin-right:2px;flex:none;width:34px;height:34px;display:grid;place-items:center;border-radius:8px;color:var(--dim)}
.bar .mic-btn:hover:not(:disabled){color:var(--text)}
.bar .on{background:var(--bad);color:var(--onbad);animation:ss-pulse 1.4s ease-in-out infinite}.bar .on:hover{background:var(--bad);color:var(--onbad)}
@keyframes ss-pulse{0%,100%{box-shadow:0 0 0 0 color-mix(in srgb,var(--bad) 50%,transparent)}50%{box-shadow:0 0 0 5px color-mix(in srgb,var(--bad) 0%,transparent)}}
@media(prefers-reduced-motion:reduce){.bar .on{animation:none}}
.stop-btn{flex:none;width:34px;height:34px;margin-right:2px;display:grid;place-items:center;border:1px solid var(--bad);border-radius:8px;color:var(--bad)}
.queue-bar{display:flex;flex-direction:column;gap:4px;max-height:150px;overflow:auto;padding:6px 8px;border:1px solid var(--line);border-radius:8px;background:var(--deep);font-size:12.5px}
.queue-head,.queue-item{display:flex;align-items:center;gap:6px;min-width:0}.queue-head{min-height:26px}.queue-head strong{font-weight:600;margin-right:auto}
.queue-paused{color:var(--bad)}.queue-bar .btn{flex:none;padding:2px 8px;font-size:12px}
.queue-item .ic{width:24px;height:24px;color:var(--dim)}.queue-item .ic svg{width:14px;height:14px}
.queue-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.queue-thumb{flex:none;display:flex;align-items:center;gap:3px;color:var(--dim)}.queue-thumb img{width:30px;height:22px;object-fit:cover;border:1px solid var(--line);border-radius:4px;display:block}
.queue-item input,.queue-item textarea{flex:1;min-width:0;min-height:0;padding:4px 6px;background:var(--soft);border:1px solid var(--line);border-radius:6px;font-size:16px}
@media(min-width:481px){.queue-item input,.queue-item textarea{font-size:12.5px}}
.fab.attn{outline:2px solid var(--bad);outline-offset:3px;animation:ss-attn 1.6s ease-in-out infinite}
@keyframes ss-attn{50%{outline-offset:7px}}
@media(prefers-reduced-motion:reduce){.fab.attn{animation:none}}
.fab-toast{position:fixed;z-index:2147483646;display:flex;flex-direction:column;gap:8px;padding:10px;background:var(--bg);border:1px solid var(--link);border-radius:10px;box-shadow:0 10px 30px #000a;font-size:13px;overflow-wrap:anywhere}
.fab-toast.ask-toast{border-color:var(--bad)}.fab-toast p{margin:0}
.fab-toast-head{display:flex;align-items:flex-start;justify-content:space-between;gap:6px}.fab-toast-head strong{font-weight:600}
.fab-toast-head .ic{width:22px;height:22px;color:var(--dim)}.fab-toast-head .ic svg{width:14px;height:14px}
.fab-toast-detail{max-height:140px;margin:0;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere}
.send{flex:none;width:34px;height:34px;display:grid;place-items:center;background:var(--act);color:var(--onact);border-radius:8px}.send:hover:not(:disabled){background:var(--act2)}
.dict-bar{display:flex;align-items:center;gap:8px;padding:6px 8px;border:1px solid var(--line);border-radius:8px;background:var(--soft);font-size:12.5px}
.dict-bar .dict-label{flex:1;min-width:0;color:var(--text);display:flex;align-items:center;gap:6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dict-bar .dict-time{color:var(--dim);font:12px ui-monospace,monospace;flex:none}
.dict-bar .btn{padding:3px 8px;font-size:12px;flex:none}
.mic-meter{display:inline-flex;align-items:center;gap:2px;height:18px;flex:none}
.mic-meter i{display:block;width:3px;height:3px;min-height:3px;max-height:16px;border-radius:2px;background:var(--dim);transition:height 70ms linear,background-color 120ms ease}
.mic-meter.active i{background:var(--act)}
@media(prefers-reduced-motion:reduce){.mic-meter i{transition:none}}
.mic-menu{position:absolute;right:8px;bottom:50px;z-index:6;min-width:220px;max-width:calc(100% - 16px);background:var(--deep);border:1px solid var(--line);border-radius:10px;box-shadow:0 12px 32px #000a;padding:4px;display:flex;flex-direction:column;gap:1px}
.mic-menu-head{padding:5px 8px 4px;font-size:11.5px;font-weight:600;color:var(--dim)}
.mic-menu-sep{height:1px;background:var(--line);margin:3px 4px}
.mic-menu button{display:flex;align-items:center;gap:7px;width:100%;padding:6px 8px;border-radius:6px;font-size:12.5px;text-align:left;color:var(--text)}
.mic-menu button:hover,.mic-menu button:focus-visible{background:var(--soft)}
.mic-menu .mm-chk{width:14px;height:14px;flex:none;display:grid;place-items:center;color:var(--act)}
.mic-menu .mm-chk svg{width:14px;height:14px}
.mic-menu .mm-lbl{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mic-menu .mm-act{color:var(--link)}
.field{display:flex;flex-direction:column;gap:4px}.field label{font-size:12.5px;color:var(--dim)}.field small{font-size:11.5px;color:var(--dim)}
.field-head{position:relative;display:flex;align-items:center;gap:5px}
.help-wrap{display:inline-flex;align-items:center}
.help-btn{width:18px;height:18px;display:grid;place-items:center;color:var(--dim);border-radius:50%;flex:none}
.help-btn svg{width:15px;height:15px}.help-btn:hover,.help-btn:focus-visible,.help-wrap[data-open] .help-btn{color:var(--link);background:var(--soft)}
.tooltip{display:none;position:absolute;left:0;right:0;top:100%;padding-top:6px;z-index:10;pointer-events:none}
.help-wrap:hover .tooltip,.help-wrap:focus-within .tooltip,.help-wrap[data-open] .tooltip{display:block}
.help-wrap[data-open] .tooltip{pointer-events:auto}
.tooltip-box{background:var(--deep);color:var(--text);border:1px solid var(--link);border-radius:8px;padding:9px 10px;font-size:12px;line-height:1.45;box-shadow:0 8px 24px #000a;display:flex;flex-direction:column;gap:6px}
.tooltip-box p{margin:0}.tooltip-box strong{font-weight:600;color:var(--text)}.tooltip-box code{font-size:11.5px;overflow-wrap:anywhere}
.dict-status{font-size:13px;overflow-wrap:anywhere}
.field-check{display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer}.field-check input{accent-color:var(--act)}
.commit-note{color:var(--dim);font-size:13px}
.rec{position:fixed;right:var(--gap);bottom:var(--gap);background:var(--bad);color:var(--onbad);border-radius:22px;padding:11px 16px;z-index:2147483646;font-weight:500}.rec:hover{background:var(--bad)!important}
.pick{position:fixed;inset:0;z-index:2147483647;background:#000c;cursor:crosshair;touch-action:none;outline:0}
.pick canvas{position:absolute}.pick .box{position:absolute;border:2px solid var(--act);box-shadow:0 0 0 9999px #0008;pointer-events:none}
.pick p{position:absolute;left:50%;top:12px;transform:translateX(-50%);margin:0;background:var(--bg);padding:6px 12px;border-radius:6px;white-space:nowrap;cursor:default}
.sheet{position:absolute;inset:0;background:var(--bg);display:flex;flex-direction:column;padding:12px;gap:8px;z-index:2}
.sheet pre{flex:1;max-height:none;margin:0}.sheet header{min-height:0;padding:0;border:0;justify-content:space-between}
.preview-src{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 10px;background:var(--soft);border:1px solid var(--line);border-radius:6px;font:12px ui-monospace,monospace;color:var(--link)}
.preview-note{padding:6px 10px;background:var(--soft);border:1px solid var(--line);border-radius:6px;font-size:13px;overflow-wrap:anywhere;max-height:90px;overflow:auto;flex:none}
.preview-src-path{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.preview-src-actions{display:flex;align-items:center;gap:6px;flex:none}.preview-src .ic{width:24px;height:24px}.preview-src .ic svg{width:15px;height:15px}
.preview-src .ic:hover{background:var(--line)}.preview-copy-msg{color:var(--dim);font:11.5px system-ui,sans-serif}
.keys{display:inline-flex;gap:3px}
kbd{display:inline-flex;align-items:center;justify-content:center;min-width:20px;height:20px;padding:0 5px;border-radius:4px;background:var(--soft);border:1px solid var(--line);color:var(--dim);font:500 11px/1 system-ui,sans-serif}
.hints{display:grid;grid-template-columns:auto auto;gap:6px 14px;margin:14px 0 0;justify-content:center;align-items:center;text-align:left}
.hints dt,.hints dd{margin:0}
.settings{flex:1;overflow:auto;display:flex;flex-direction:column;gap:4px}
.settings h3{margin:12px 0 2px;font-size:13px;font-weight:600}.settings h3:first-child{margin-top:0}
.settings .set{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:34px}
.settings select{flex:0 1 160px}.settings p{color:var(--dim);font-size:13px}
.settings .key{min-height:30px;min-width:70px;padding:3px 8px;border:1px solid var(--line);display:flex;justify-content:center;align-items:center;font-size:13px}
.settings .key.listen{border-color:var(--link);color:var(--link)}
.seg{display:flex;border:1px solid var(--line);border-radius:8px;padding:2px;gap:2px}
.seg button{padding:4px 10px;font-size:13px}.seg button[aria-pressed=true]{background:var(--act);color:var(--onact)}
.pair{padding:16px;display:flex;flex-direction:column;gap:10px}.pair input{background:var(--soft);border:1px solid var(--line);border-radius:6px;padding:8px;font-size:16px;width:100%}
.pair p{margin:0}
.changes{border:1px solid var(--line);border-radius:8px;background:var(--deep);overflow:hidden;font-size:12.5px}
.changes-head{display:flex;align-items:center;gap:6px;padding:7px 9px;background:var(--soft);border-bottom:1px solid var(--line)}
.changes-head strong{font-weight:600;color:var(--text)}
.changes-counts{display:inline-flex;gap:5px;font:12px ui-monospace,monospace}.c-add{color:var(--add)}.c-del{color:var(--del)}
.changes-head .btn{margin-left:auto;padding:3px 8px;font-size:12px}
.changes-note{padding:6px 9px;color:var(--dim);border-bottom:1px solid var(--line);font-size:12px}
.changes-err{padding:6px 9px;color:var(--bad);border-bottom:1px solid var(--line);font-size:12px}
.chg-file{border-bottom:1px solid var(--line)}.chg-file:last-child{border-bottom:0}
.chg-file>summary{list-style:none;display:flex;align-items:center;gap:6px;padding:6px 9px;cursor:pointer;user-select:none}
.chg-file>summary::-webkit-details-marker{display:none}
.chg-file>summary:hover{background:var(--soft)}
.chg-st{font:600 11px ui-monospace,monospace;width:14px;text-align:center;flex:none;color:var(--dim)}
.chg-path{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:12px ui-monospace,monospace;color:var(--text)}
.chg-tag{font-size:11px;color:var(--dim);flex:none}.chg-tag.ok{color:var(--add)}
.chg-file>summary .btn{padding:2px 7px;font-size:11.5px;flex:none}
.chg-body{border-top:1px solid var(--line);background:var(--bg)}
.chg-msg{padding:7px 9px;color:var(--dim);font-size:12px}
.chg-hunk{border-bottom:1px solid var(--line)}.chg-hunk:last-child{border-bottom:0}
.chg-hunk-head{display:flex;align-items:center;gap:6px;padding:4px 8px;background:var(--soft);color:var(--dim);font:11.5px ui-monospace,monospace}
.chg-hunk-head span{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.chg-hunk-head .btn{padding:2px 7px;font-size:11px;flex:none}
.chg-lines{margin:0;padding:4px 0;border:0;border-radius:0;background:transparent;max-height:240px;font:11.5px/1.45 ui-monospace,monospace;white-space:pre;overflow:auto}
.chg-lines div{padding:0 8px}
.chg-lines .l-add{background:color-mix(in srgb,var(--add) 14%,transparent)}.chg-lines .l-del{background:color-mix(in srgb,var(--del) 14%,transparent)}
.chg-edit{padding:8px;display:flex;flex-direction:column;gap:6px;background:var(--bg)}
.chg-edit textarea{font:12px/1.45 ui-monospace,monospace;min-height:72px;max-height:220px;white-space:pre;overflow:auto}
.chg-edit .row{align-items:center}
.chg-edit .error{font-size:12px;margin:0}
.mcp-pill{font-size:11px;padding:2px 7px;border-radius:999px;background:var(--soft);border:1px solid var(--link);color:var(--link);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:140px}
.settings .field-head{margin:12px 0 2px}.settings .field-head h3{margin:0}
.mcp-banner{font-size:12px;padding:6px 8px;border-radius:6px;background:var(--soft);border:1px solid var(--line);color:var(--dim);margin:2px 0 4px}
.mcp-banner.bad{border-color:var(--bad);color:var(--bad)}
.mcp-tools{display:flex;flex-direction:column;gap:5px;margin:4px 0 6px}
.mcp-tools-group{font-size:11.5px;font-weight:600;color:var(--dim);margin-top:4px}
.mcp-tool-row{display:flex;align-items:flex-start;gap:8px;font-size:12.5px;cursor:pointer}
.mcp-tool-row input{accent-color:var(--act);margin-top:2px;flex:none}
.mcp-tool-meta{display:flex;flex-direction:column;gap:1px;min-width:0}
.mcp-tool-desc{font-size:11.5px;color:var(--dim)}
.mcp-tool-cap{font-size:11.5px;color:var(--bad)}
.mcp-details{margin:2px 0 4px}
.mcp-details>summary{font-size:12.5px;color:var(--link);cursor:pointer;padding:2px 0;user-select:none}
.mcp-sheet-body{flex:1;overflow:auto;display:flex;flex-direction:column;gap:8px;min-height:0}
.mcp-status-row{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px;border-radius:6px;background:var(--soft);border:1px solid var(--line);font-size:12px;flex-wrap:wrap}
.mcp-badge{font-weight:600;font-size:11.5px;padding:1px 6px;border-radius:999px;border:1px solid var(--line)}
.mcp-badge.on{color:var(--add);border-color:var(--add)}.mcp-badge.off{color:var(--dim)}
.mcp-snippet{display:flex;flex-direction:column;gap:4px}
.mcp-snippet-head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;color:var(--dim)}
.mcp-snippet-actions{display:inline-flex;align-items:center;gap:6px;flex:none}
.mcp-snippet pre{margin:0;max-height:140px;font-size:11.5px;flex:none}
.mcp-steps{display:flex;flex-direction:column;gap:3px;font-size:12px;margin:2px 0}
.mcp-step-ok{color:var(--add)}.mcp-step-bad{color:var(--bad)}.mcp-step-dim{color:var(--dim)}
`;

const state = { chat: load(sessionStorage, 'chat'), items: [], settings: [], agents: [], agent: null, ready: false, busy: false, drafts: [], repo: null, dictation: null, diagnostics: null, mcp: null, queue: [], queuePaused: false, queuePauseReason: null, queuePauseDetail: null };
const MAX_QUEUE = 5; // as in the hub
const RESTORE_MS = 15_000; // how long a follow-up without an answer waits for the hub to come back
const pendingEnqueues = new Map(); // id -> { id, text, drafts, target, triageRefs, timer, socket }: sent, and the hub has not said that it has them
const queuedVerifyMeta = new Map(); // id -> { target, triageRefs }: what the card of a queued turn needs
const hadActiveChatOnBoot = !companion && load(sessionStorage, 'activeChat') === '1'; // something was going on when the page was reloaded
let hasReceivedChatSnapshot = false;
let awaitingBootToast = hadActiveChatOnBoot;
let attention = null; // what the closed chat wants, in the button's label
let toast = null; // { kind: 'ask' | 'done', id, el, shown, onShow, measure, dispose } beside the button
let dismissedAsk = null; // the approval whose popover was hidden
const pendingPermission = () => state.items.findLast((x) => x.type === 'permission' && !x.answer) ?? null;
// So a page reloaded with the chat closed joins again only when there is something to follow.
function syncActiveChatFlag() {
  if (companion || !hasReceivedChatSnapshot || !chatJoined) return;
  keep(sessionStorage, 'activeChat', state.busy || state.queue.length || pendingPermission() ? '1' : null);
}
// crypto.randomUUID() is missing on plain http pages other than localhost.
function makeUuid() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('').replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
}
const savedPageId = !companion ? load(sessionStorage, 'pageId') : null;
if (!companion) keep(sessionStorage, 'pageId', null);
let pageId = !companion ? (savedPageId || crypto.randomUUID()) : null;
let hubClockOffsetMs = 0;
const getHubNow = () => Date.now() + hubClockOffsetMs;
const syncHubClock = (serverNow) => {
  if (typeof serverNow === 'number' && Number.isFinite(serverNow)) hubClockOffsetMs = serverNow - Date.now();
};
const cancelledMcpReqs = new Set();
let chatJoined = false;
let joinRequested = false;
let mcpSheet = null;
let lastPresenceProbeAt = 0;
let presenceProbing = false;
const diffUi = new Map(); // `${chatId}:${itemId}` -> { expanded, editors, saved, cardError, reverting }
const pendingFileReqs = new Map(); // requestId -> { chatId, itemId, path, hunkIndex, kind }
const HUNK_GONE = 'This hunk no longer exists.';
let fileReqSeq = 0;
const nextFileReqId = () => `f-${++fileReqSeq}-${Date.now()}`;
const uiFor = (chatId, itemId) => {
  const key = `${chatId ?? ''}:${itemId}`;
  let u = diffUi.get(key);
  if (!u) {
    u = { expanded: new Set(), editors: new Map(), saved: new Map(), cardError: null, reverting: new Set() };
    diffUi.set(key, u);
  }
  return u;
};
let prefs = cleanPrefs(JSON.parse(load(localStorage, 'prefs') ?? 'null')); // a copy, until the hub answers
let unsaved = false;
let ws = null;
let token = null;
let retry = 0;
let clip = null;

// ---------- layout ----------
const host = h('div');
host.dataset.screensquire = '';
const shadow = host.attachShadow({ mode: 'open' });
const root = h('div', { className: companion ? 'root full' : 'root' });
shadow.append(h('style', { textContent: [CSS_TEXT, PICKER_CSS, ANNOTATE_CSS, LAYOUT_CSS, TRIAGE_CSS, VERIFY_CSS].join('\n') }), root);
// The app's own shortcuts must not fire while typing here.
for (const type of ['keydown', 'keyup', 'keypress', 'paste', 'copy', 'cut']) host.addEventListener(type, (e) => e.stopPropagation());

const button = (name, label, onclick, className = 'ic') => h('button', { type: 'button', className, title: label, 'aria-label': label, onclick }, icon(name));
const fab = h('button', { type: 'button', className: 'fab', title: 'Open ScreenSquire', 'aria-label': 'Open ScreenSquire', onclick: () => !dragged && setOpen(true) }, h('img', { src: new URL('mark.svg', BASE).href, alt: '' }));
let activeProblems = 0; // as shown on the badge
const triage = createTriage({
  isEnabled: () => !companion && prefs.errorBadge !== false,
  onAttach: attachTriage,
  onChange: (count) => {
    activeProblems = count;
    updateFabLabel();
  },
  onDismissEmpty: () => input.focus(),
  onResolveStack: async (id, text) => {
    const answer = await resolveSourceViaHub({ stacks: [{ id, text }] });
    return answer ? { ok: true, ...answer.stacks?.[0] } : { ok: false };
  },
});
fab.append(triage.badge);
function updateFabLabel() {
  const label = `Open ScreenSquire${attention ? ` — ${attention}` : ''}${activeProblems > 0 ? ` (${plural(activeProblems, 'runtime problem')})` : ''}`;
  const combo = prefs.keys.chat;
  fab.setAttribute('aria-label', label);
  fab.title = combo ? `${label} (${keyLabels(combo, MAC).join(MAC ? '' : '+')})` : label;
}
const seenSignatures = createSeenSignatureTracker(); // what is not new in the next turn
if (!companion) {
  const initialProblems = getProblems(); // recorded before this line
  triage.seed(initialProblems);
  seenSignatures.seed(initialProblems);
  triage.sync();
  onProblem((problem, meta) => {
    triage.push(problem, meta);
    seenSignatures.record(problem);
  });
}
const verifyStore = createVerifyStore({
  onPruneImage: (entry) => {
    if (state.chat === entry.chatId) syncVerifyCard(entry.itemId);
  },
});
let pendingTurn = null; // sent, and its card has not arrived yet
let activeWatch = null; // ends the live watch of the newest card
const rec = h('button', { type: 'button', className: 'rec', textContent: 'Stop clip', hidden: true, onclick: () => clip?.stop() });
const picks = h('div', { className: 'picks' });
const repoBar = h('div', { className: 'repo', hidden: true });
const log = h('div', { className: 'log', role: 'log' });
const chips = h('div', { className: 'chips' });
const dictBar = h('div', { className: 'dict-bar', hidden: true });
const origBar = h('div', { className: 'dict-bar', hidden: true });
const queueBar = h('div', { className: 'queue-bar', role: 'group', 'aria-label': 'Queued messages', hidden: true });
const input = h('textarea', {
  placeholder: 'What should change?',
  'aria-label': 'Message',
  oninput: () => {
    checkLastInsertion();
    updateSendBtn();
  },
  onkeydown: (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    // Any Enter that does not send adds a line, so nothing is sent by surprise.
    if (enterCombo(e, MAC) === prefs.send) sendOrQueue();
    else if (!input.ownerDocument.execCommand('insertText', false, '\n')) input.setRangeText('\n', input.selectionStart, input.selectionEnd, 'end');
  },
  onpaste: pasteImages,
});
const action = (name, label, title, run) => h('button', { type: 'button', className: 'tool-btn', title, onclick: run }, icon(name), label);
const screenBtn = action('screen', 'Screen', 'Attach a screenshot', () => attempt(shoot));
const regionBtn = action('region', 'Region', 'Drag over part of the screen', () => attempt(shootRegion));
const pickBtn = action('pick', 'Pick', 'Pick a page element', () => attempt(shootElement));
pickBtn.hidden = companion;
const clipBtn = action('clip', 'Clip', 'Record up to a minute', () => attempt(toggleClip));
const micBtn = h('button', {
  type: 'button',
  className: 'mic-btn',
  'aria-label': 'Dictate with your voice',
  'aria-pressed': 'false',
  title: 'Dictate with your voice — right-click to choose microphone',
  onclick: () => {
    micMenu?.close();
    toggleDictation();
  },
  oncontextmenu: (e) => {
    e.preventDefault();
    openMicMenu();
  },
}, icon('mic'));
const stopBtn = button('stop', 'Stop', () => post({ t: 'cancel' }), 'stop-btn');
stopBtn.hidden = true;
const sendBtn = h('button', { type: 'button', className: 'send', onclick: () => sendOrQueue() });
const sendOrQueue = () => (state.busy ? queueFollowUp() : send());
function updateSendBtn() {
  const connected = ws?.readyState === 1;
  const room = state.queue.length + pendingEnqueues.size < MAX_QUEUE;
  sendBtn.disabled = !connected || (state.busy && !(room && (input.value.trim() || state.drafts.length)));
}
const settingsBtn = button('settings', 'Settings', openSettings);
const floatBtn = button('float', 'Float above other windows', float);
floatBtn.hidden = !('documentPictureInPicture' in window);
const dockBtn = button('dockRight', 'Dock panel to right side', () => {
  const mode = prefs.panel.mode !== 'floating' ? 'floating' : root.dataset.x === 'left' ? 'dock-left' : 'dock-right';
  savePrefs({ panel: { ...prefs.panel, mode } });
});
function updateDockBtn() {
  dockBtn.hidden = companion || host.ownerDocument !== document;
  const [name, label] = prefs.panel.mode !== 'floating' ? ['undock', 'Undock to floating panel']
    : root.dataset.x === 'left' ? ['dockLeft', 'Dock panel to left side'] : ['dockRight', 'Dock panel to right side'];
  if (dockBtn.title === label) return;
  dockBtn.title = label;
  dockBtn.setAttribute('aria-label', label);
  dockBtn.replaceChildren(icon(name));
}
const sideBtn = button('sidebar', 'Open chat history', () => setHistory(!historyOpen), 'ic side');
const mcpPill = h('span', { className: 'mcp-pill', role: 'status', hidden: true });
let mcpPillTimer = null;
function showMcpActivity(toolName) {
  mcpPill.textContent = `MCP: ${toolName}`;
  mcpPill.hidden = false;
  clearTimeout(mcpPillTimer);
  mcpPillTimer = setTimeout(() => {
    mcpPill.hidden = true;
    mcpPill.textContent = '';
  }, 2000);
}
const chatBox = h(
  'section',
  { className: 'chat', 'aria-label': 'ScreenSquire' },
  h('header', {},
    h('div', { className: 'brandbar' },
      sideBtn,
      wordmark({ trail: false }),
      mcpPill,
      h('div', { className: 'win-actions' }, settingsBtn, dockBtn, floatBtn, companion ? null : button('close', 'Close', () => setOpen(false)))),
    h('div', { className: 'ctrl' },
      picks,
      button('plus', 'New chat', () => {
        setHistory(false);
        cancelDictation();
        post({ t: 'new' });
      }))),
  repoBar,
  log,
  triage.strip,
  h('footer', {}, dictBar, origBar, queueBar, chips, input, h('div', { className: 'bar' },
    screenBtn, regionBtn, pickBtn, clipBtn, micBtn, stopBtn, sendBtn)),
);
const past = h('div', { className: 'past' });
const search = h('input', { type: 'search', placeholder: 'Search chats', 'aria-label': 'Search chats', autocomplete: 'off', oninput: () => {
  clearTimeout(searching);
  searching = setTimeout(askHistory, 150);
} });
const hist = h('aside', { className: 'hist', 'aria-label': 'Chat history', onkeydown: (e) => {
  if (e.key === 'Escape' && !(e.target === search && search.value)) setHistory(false);
} }, h('div', {}, h('header', {}, h('h2', { textContent: 'Chats' }), button('sidebar', 'Close chat history', () => setHistory(false))), search, past));
const main = h('div', { className: 'panel', hidden: true }, h('div', { className: 'panel-body' }, hist, chatBox));
root.append(fab, main, rec);

function setOpen(open) {
  keep(sessionStorage, 'open', open ? '1' : null);
  if (!open) {
    micMenu?.close();
    setHistory(false);
    cancelDictation();
  }
  main.hidden = !open;
  fab.hidden = open || companion;
  if (open) {
    dismissedAsk = null;
    attention = null;
    connect({ join: true });
    input.focus();
  }
  syncAttention();
}

// ---------- history ----------
let historyOpen = false;
let settings = null; // the open settings sheet
// When the list lies over the chat, the chat must not take focus.
const coverChat = () => (chatBox.inert = historyOpen && (main.classList.contains('hist-overlay') || getComputedStyle(hist).position === 'absolute'));
let searching = 0;
let chatList = [];
const removed = new Set(); // deleted while the list is open, so it can offer to undo
const askHistory = () => post({ t: 'history', query: search.value }) || past.replaceChildren(h('p', { textContent: 'Not connected to the hub.' }));
function setHistory(open) {
  if (open === historyOpen) return;
  if (open) micMenu?.close();
  historyOpen = open;
  hist.classList.toggle('open', open);
  sideBtn.title = open ? 'Close chat history' : 'Open chat history';
  sideBtn.setAttribute('aria-label', sideBtn.title);
  sideBtn.setAttribute('aria-expanded', String(open));
  coverChat();
  if (open) {
    removed.clear();
    search.value = '';
    askHistory();
    if (!matchMedia('(pointer:coarse)').matches) search.focus({ preventScroll: true }); // no keyboard popping up on a phone
  } else if (!main.hidden) sideBtn.focus();
}
sideBtn.setAttribute('aria-expanded', 'false');

function renderHistory() {
  const now = new Date();
  const dayStart = (back) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - back).getTime();
  const [today, yesterday] = [dayStart(0), dayStart(1)];
  const dayOf = (at) => (at >= today ? 'Today' : at >= yesterday ? 'Yesterday' : 'Earlier');
  const when = (at) => {
    const d = new Date(at);
    if (at >= yesterday) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    return d.toLocaleDateString([], { month: 'short', day: 'numeric', ...(d.getFullYear() !== now.getFullYear() && { year: 'numeric' }) });
  };
  const row = (c) => {
    if (removed.has(c.id)) return h('div', { className: 'item gone' }, 'Chat deleted', h('button', { type: 'button', textContent: 'Undo', 'data-id': c.id, onclick: () => post({ t: 'undelete', id: c.id }) }));
    const current = c.id === state.chat;
    const live = { working: 'Working', asking: 'Needs your answer' }[c.state];
    return h('div', { className: current ? 'item now' : 'item' },
      h('button', { type: 'button', className: 'go', title: c.title, 'aria-current': String(current), onclick: () => {
        if (!current && !post({ t: 'open', id: c.id })) return askHistory();
        setHistory(false);
        input.focus();
      } }, h('span', { textContent: c.title }), h('span', { className: live ? 'live' : '', textContent: `${c.agent}, ${live ?? when(c.at)}` })),
      h('button', { type: 'button', className: 'ic', title: 'Delete chat', 'aria-label': `Delete chat: ${c.title}`, 'data-id': c.id, onclick: () => post({ t: 'delete', id: c.id }) }, icon('trash')));
  };
  const focused = past.contains(shadow.activeElement) && shadow.activeElement.dataset.id;
  let day = null;
  past.replaceChildren(...chatList.flatMap((c) => {
    const next = dayOf(c.at);
    const head = next === day ? [] : [h('h3', { textContent: next })];
    day = next;
    return [...head, row(c)];
  }));
  if (!chatList.length) past.append(h('p', { textContent: search.value.trim() ? 'No chats match your search.' : 'No chats in this project yet.' }));
  if (focused) past.querySelector(`[data-id="${focused}"]`)?.focus();
}

// ---------- moving the button ----------
// It rests against an edge: `side`, and how far along that edge from 0 to 1. The chat opens from the same corner.
const SIZE = 56;
const MARGIN = 16;
let spot = { side: 'right', at: 1 };
let dragged = false; // the click that ends a drag must not open the chat
try {
  const saved = JSON.parse(load(localStorage, 'spot'));
  if (['left', 'right', 'top', 'bottom'].includes(saved?.side) && saved.at >= 0 && saved.at <= 1) spot = saved;
} catch {
  // keep the default
}
function place(next) {
  if (next) {
    spot = next;
    keep(localStorage, 'spot', JSON.stringify(spot));
  }
  const { side, at } = spot;
  const upright = side === 'left' || side === 'right';
  const along = `calc(${MARGIN}px + (100${upright ? 'dvh' : 'vw'} - ${SIZE + 2 * MARGIN}px) * ${at})`;
  fab.style.cssText = `${side}:${MARGIN}px;${upright ? 'top' : 'left'}:${along}`;
  root.dataset.x = upright ? side : at < 0.5 ? 'left' : 'right';
  root.dataset.y = upright ? (at < 0.5 ? 'top' : 'bottom') : side;
  layout.sync();
  updateDockBtn();
  syncFabToast();
}
const share01 = (px, total) => Math.min(1, Math.max(0, (px - MARGIN) / Math.max(1, total - SIZE - 2 * MARGIN)));

fab.addEventListener('pointerdown', (e) => {
  dragged = false;
  if (e.button) return;
  fab.setPointerCapture(e.pointerId); // from the start, or a fast drag outruns the button
  const box = fab.getBoundingClientRect();
  const [dx, dy] = [e.clientX - box.x, e.clientY - box.y];
  const move = (m) => {
    if (!dragged && Math.hypot(m.clientX - e.clientX, m.clientY - e.clientY) < 5) return;
    dragged = true;
    fab.classList.add('drag');
    fab.style.cssText = `left:${Math.min(innerWidth - SIZE, Math.max(0, m.clientX - dx))}px;top:${Math.min(innerHeight - SIZE, Math.max(0, m.clientY - dy))}px`;
    syncFabToast();
  };
  const end = () => {
    fab.removeEventListener('pointermove', move);
    fab.removeEventListener('pointerup', end);
    fab.removeEventListener('pointercancel', end);
    fab.classList.remove('drag');
    if (!dragged) return;
    const { x, y } = fab.getBoundingClientRect();
    const gaps = { left: x, right: innerWidth - SIZE - x, top: y, bottom: innerHeight - SIZE - y };
    const side = Object.keys(gaps).reduce((a, b) => (gaps[b] < gaps[a] ? b : a));
    place({ side, at: side === 'left' || side === 'right' ? share01(y, innerHeight) : share01(x, innerWidth) });
  };
  fab.addEventListener('pointermove', move);
  fab.addEventListener('pointerup', end);
  fab.addEventListener('pointercancel', end);
});
fab.addEventListener('keydown', (e) => {
  dragged = false;
  const to = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'top', ArrowDown: 'bottom' }[e.key];
  if (!to || e.altKey || e.ctrlKey || e.metaKey) return;
  e.preventDefault();
  const upright = (side) => side === 'left' || side === 'right';
  if (upright(to) !== upright(spot.side)) place({ ...spot, at: Math.min(1, Math.max(0, spot.at + (to === 'left' || to === 'top' ? -0.1 : 0.1))) });
  else place({ ...spot, side: to });
});
const layout = attachPanelLayout({
  root,
  panel: main,
  getPanelPrefs: () => prefs.panel,
  onCommit: (panel) => savePrefs({ panel }),
  onLayout: ({ effective, mode, panelPrefs }) => {
    coverChat();
    settings?.updateSize(effective, mode, panelPrefs);
  },
});
place();
addEventListener('resize', () => {
  layout.sync();
  syncFabToast();
});

// ---------- what the closed chat wants ----------
const isMinimized = () => !companion && host.ownerDocument === document && main.hidden;
const lastTurnItems = () => state.items.slice(state.items.findLastIndex((x) => x.type === 'user') + 1);

function closeToast() {
  toast?.dispose?.();
  toast?.el.remove();
  toast = null;
}
function openToast(next) {
  closeToast();
  toast = { shown: false, ...next };
  toast.el.hidden = true;
  root.append(toast.el);
  syncFabToast();
}
// Beside the button, on the side with room, and inside the window.
function syncFabToast() {
  if (!toast) return;
  const visible = isMinimized() && !modalActive;
  toast.el.hidden = !visible;
  if (visible && !toast.shown) toast.onShow?.();
  toast.shown = visible;
  if (!visible) return;
  const box = fab.getBoundingClientRect();
  const toRight = fab.classList.contains('drag') ? box.x + box.width / 2 < innerWidth / 2 : root.dataset.x === 'left';
  const room = (toRight ? innerWidth - box.right : box.left) - 20;
  toast.el.style.cssText = `width:${Math.max(160, Math.min(300, room))}px`;
  toast.measure?.();
  const { offsetWidth: w, offsetHeight: hgt } = toast.el;
  const clamp = (v, max) => Math.max(8, Math.min(v, max));
  toast.el.style.left = `${clamp(toRight ? box.right + 12 : box.left - 12 - w, innerWidth - w - 8)}px`;
  toast.el.style.top = `${clamp(box.y + (box.height - hgt) / 2, innerHeight - hgt - 8)}px`;
}

function syncAttention() {
  const ask = isMinimized() ? pendingPermission() : null;
  fab.classList.toggle('attn', Boolean(ask));
  if (ask) attention = 'Approval needed';
  else if (attention === 'Approval needed' || state.busy) attention = null;
  if (!isMinimized() || (toast?.kind === 'ask' && toast.id !== ask?.id)) closeToast();
  if (ask && toast?.id !== ask.id && dismissedAsk !== ask.id) showApprovalToast(ask);
  updateFabLabel();
}

const toastHead = (text, label, close) => h('div', { className: 'fab-toast-head' }, h('strong', { textContent: text }), button('close', label, close, 'ic'));
const toastBtn = (text, onclick, className = 'btn') => h('button', { type: 'button', className, textContent: text, onclick });

// Allows only what can be read in full right here. Nothing gets the focus, so no key press meant for the app answers it.
function showApprovalToast(item) {
  const detail = item.detail ?? '';
  const isReject = (o) => /^reject/.test(o.kind ?? '');
  let shownAt = Infinity;
  let complex = null;
  const open = () => {
    setOpen(true);
    log.children[state.items.findIndex((x) => x.type === 'permission' && x.id === item.id)]?.scrollIntoView({ block: 'center' });
  };
  const pre = detail ? h('pre', { className: 'fab-toast-detail', tabIndex: 0, 'aria-label': 'Full request', textContent: detail }) : null;
  const note = h('p', { textContent: 'Open chat to review full command before allowing' });
  const row = h('div', { className: 'row' });
  const answerBtn = (o) => toastBtn(o.name, () => {
    if (!isReject(o) && performance.now() - shownAt < 350) return; // a click that was meant for the app
    post({ t: 'answer', id: item.id, option: o.id });
  }, o.kind === 'allow_once' ? 'btn main' : 'btn');
  const measure = () => {
    const now = complex || /[\r\n\u2028\u2029]/.test(detail) || detail.length > 160 || Boolean(pre && pre.scrollHeight > pre.clientHeight);
    if (now === complex) return;
    complex = now;
    note.hidden = !complex;
    row.replaceChildren(...item.options.filter((o) => !complex || isReject(o)).map(answerBtn), toastBtn('Open', open, complex ? 'btn main' : 'btn'));
  };
  const hideIt = () => {
    dismissedAsk = item.id;
    closeToast();
  };
  openToast({
    kind: 'ask', id: item.id, measure,
    onShow: () => (shownAt = performance.now()),
    el: h('div', { className: 'fab-toast ask-toast', role: 'alertdialog', 'aria-label': 'Approval needed', onkeydown: (e) => e.key === 'Escape' && hideIt() },
      toastHead('Approval needed', 'Hide', hideIt), h('p', { textContent: item.title }), pre, note, row),
  });
}

// Says first how the turn ended: a crash or a stop is never hidden behind the files it changed.
function showTurnCompletionToast(turnItems) {
  const card = turnItems.find((x) => x.type === 'changes');
  const failed = turnItems.some((x) => x.type === 'error');
  const stopped = turnItems.some((x) => x.type === 'notice' && x.text.startsWith('Stopped:'));
  const nextStarting = state.queue.length > 0 && !state.queuePaused;
  const headline = [
    failed ? 'Turn failed' : stopped ? 'Turn stopped' : card ? 'Done' : 'Reply ready',
    card && `${plural(card.files.length, 'file')} changed`,
    nextStarting && 'next message starting',
  ].filter(Boolean).join(' · ');
  const before = () => (card ? verifyStore.get(`${state.chat}:${card.id}`) : null);
  let timer = 0;
  const wait = () => {
    clearTimeout(timer);
    timer = setTimeout(closeToast, 8000);
  };
  const el = h('div', {
    className: 'fab-toast', role: 'status',
    onpointerenter: () => clearTimeout(timer),
    onfocusin: () => clearTimeout(timer),
    onpointerleave: () => el.contains(shadow.activeElement) || wait(),
    onfocusout: (e) => el.contains(e.relatedTarget) || el.matches(':hover') || wait(),
    onkeydown: (e) => e.key === 'Escape' && closeToast(),
  },
  toastHead(headline, 'Dismiss', closeToast),
  h('div', { className: 'row' },
    toastBtn('Open', () => setOpen(true), 'btn main'),
    !nextStarting && before()?.target?.beforeImage ? toastBtn('Compare', () => {
      const v = before();
      setOpen(true);
      if (v) compareTarget(card, v);
    }) : null));
  attention = 'Turn finished';
  updateFabLabel();
  openToast({ kind: 'done', id: null, el, onShow: wait, dispose: () => clearTimeout(timer) });
}

// ---------- connection ----------
async function getToken() {
  const res = await fetch(new URL('token', BASE), { method: 'POST' }).catch(() => null);
  if (res?.ok) return (await res.json()).token;
  return res ? load(localStorage, 'token') : undefined; // undefined: hub unreachable
}

const currentPageMeta = () => ({
  pageId,
  url: redactText(location.href),
  title: document.title,
  visible: document.visibilityState === 'visible',
  visibilityState: document.visibilityState,
  focused: document.hasFocus(),
  mcp: 1,
});
const sendTabMeta = () => {
  if (!companion && ws?.readyState === 1) post({ t: 'tabMeta', ...currentPageMeta() });
};
const wantsMcpPresence = () => !companion && Boolean(state.mcp?.enabled);
// Joining a chat starts its agent, so a tab with the chat closed joins only while something is going on in it.
const needsChat = () => companion || !main.hidden || state.busy || state.queue.length > 0 || Boolean(pendingPermission()) || (!hasReceivedChatSnapshot && hadActiveChatOnBoot);

async function initPresence({ force = false } = {}) {
  if (companion || ws || !main.hidden || presenceProbing) return;
  if (!force && Date.now() - lastPresenceProbeAt < 3000) return;
  lastPresenceProbeAt = Date.now();
  presenceProbing = true;
  try {
    const tok = await getToken();
    if (!tok) return;
    token = tok;
    const res = await fetch(new URL('api/mcp/state', BASE), { headers: { authorization: `Bearer ${tok}` } }).catch(() => null);
    if (!res?.ok) return;
    const data = await res.json().catch(() => null);
    if (data?.mcp) state.mcp = data.mcp;
    if (state.mcp?.enabled && !ws && main.hidden) connect({ join: needsChat() });
  } finally {
    presenceProbing = false;
  }
}

async function connect({ join = true } = {}) {
  if (ws) {
    if (join) {
      if (ws.readyState === 1 && !chatJoined && !joinRequested) {
        joinRequested = true;
        post({ t: 'joinChat', chat: state.chat });
      } else if (ws.pendingJoin === false) ws.pendingJoin = true;
    }
    return;
  }
  const slot = { pendingJoin: join };
  ws = slot; // reserves the slot while the token loads
  token = await getToken();
  if (!token) {
    ws = null;
    if (!slot.pendingJoin && main.hidden && !companion) return;
    if (token === null) return askToken();
    return reconnect();
  }
  const shouldJoin = Boolean(slot.pendingJoin || !main.hidden || companion);
  const url = new URL('ws', BASE);
  url.protocol = url.protocol.replace('http', 'ws');
  const socket = (ws = new WebSocket(url));
  socket.onopen = () => {
    const joinNow = Boolean(shouldJoin || !main.hidden || companion);
    if (joinNow) joinRequested = true;
    socket.send(
      JSON.stringify({
        t: 'hello',
        token,
        ...(joinNow ? { chat: state.chat } : { join: false }),
        ...(!companion && { page: currentPageMeta() }),
      }),
    );
  };
  socket.onmessage = (e) => receive(JSON.parse(e.data));
  socket.onclose = (e) => {
    ws = null;
    chatJoined = false;
    joinRequested = false;
    state.ready = false;
    for (const reqId of pendingSourceReqs.keys()) settleSourceReq(reqId, null);
    if (sheet?.go.disabled) sheet.done('The connection was lost. Check the branch and log before trying again.');
    const affected = new Set();
    for (const [reqId, req] of pendingFileReqs) {
      pendingFileReqs.delete(reqId);
      const u = diffUi.get(`${req.chatId}:${req.itemId}`);
      if (!u) continue;
      if (req.kind === 'revert') {
        u.reverting.clear();
        u.cardError = 'Connection lost. Try again when reconnected.';
      } else {
        const ed = u.editors.get(req.path);
        if (ed) {
          ed.saving = false;
          ed.loading = false;
          ed.error = 'Connection lost. Try again when reconnected.';
        } else {
          u.cardError = 'Connection lost. Try again when reconnected.';
        }
      }
      if (req.chatId === state.chat) affected.add(req.itemId);
    }
    for (const id of affected) rerenderChangeCard(id);
    dictationSheet?.lost();
    mcpSheet?.lost();
    settings?.lost();
    // The hub may have taken these just before: that is known once this page is back in the chat.
    for (const p of pendingEnqueues.values()) p.timer ??= setTimeout(() => restoreFollowUps([p], 'The hub cannot be reached. Your follow-up is back in the message box.'), RESTORE_MS);
    renderBar();
    if (e.code === 4401) {
      restoreFollowUps([...pendingEnqueues.values()], 'Your follow-up was not sent and is back in the message box.');
      keep(localStorage, 'token', null);
      if (companion || !main.hidden) askToken('That token was not accepted.');
    } else reconnect();
  };
}

function reconnect() {
  if (retry === 1 && (companion || !main.hidden)) showEmpty('Cannot reach the ScreenSquire hub. Start it in your project with: screensquire');
  setTimeout(
    () => (needsChat() || wantsMcpPresence()) && connect({ join: needsChat() }),
    Math.min(10000, 500 * 2 ** retry++),
  );
}

function askToken(problem) {
  const field = h('input', { type: 'password', placeholder: 'Pairing token', 'aria-label': 'Pairing token' });
  log.replaceChildren(
    h('form', { className: 'pair', onsubmit: (e) => {
      e.preventDefault();
      keep(localStorage, 'token', field.value.trim());
      connect();
    } },
    h('p', { textContent: problem ?? 'This device is not paired yet.' }),
    h('p', { textContent: 'On your computer run “screensquire token” and paste the result here.' }),
    field, h('button', { className: 'btn main', textContent: 'Pair' })),
  );
}

const post = (msg) => {
  if (ws?.readyState !== 1) return false;
  ws.send(JSON.stringify(msg));
  return true;
};

// Asks the hub which project files a location or a stack stands for. Null when no answer came.
let sourceReqSeq = 0;
const pendingSourceReqs = new Map(); // reqId -> { resolve, timer }
function resolveSourceViaHub(payload, { timeoutMs = 1500 } = {}) {
  return new Promise((resolve) => {
    const reqId = String(++sourceReqSeq);
    if (!post({ t: 'resolveSource', reqId, origin: location.origin, ...payload })) return resolve(null);
    pendingSourceReqs.set(reqId, { resolve, timer: setTimeout(() => settleSourceReq(reqId, null), timeoutMs) });
  });
}
function settleSourceReq(reqId, answer) {
  const req = pendingSourceReqs.get(reqId);
  if (!req) return;
  pendingSourceReqs.delete(reqId);
  clearTimeout(req.timer);
  req.resolve(answer);
}

function receive(m) {
  retry = 0;
  if (m.t === 'presence') {
    if (typeof m.pageId === 'string' && m.pageId) pageId = m.pageId;
    syncHubClock(m.serverNow);
    if (m.mcp !== undefined) state.mcp = m.mcp;
    if (!main.hidden && !chatJoined && !joinRequested) {
      joinRequested = true;
      post({ t: 'joinChat', chat: state.chat });
    }
    settings?.draw();
    mcpSheet?.draw();
  } else if (m.t === 'mcp') {
    state.mcp = m.mcp;
    settings?.draw();
    mcpSheet?.draw();
    if (!companion && main.hidden && !chatJoined && !m.mcp?.enabled && ws?.readyState === 1) {
      lastPresenceProbeAt = 0;
      ws.close(1000, 'MCP disabled');
    }
  } else if (m.t === 'mcpConfigSaved') {
    state.mcp = m.mcp;
    settings?.draw();
    mcpSheet?.draw();
  } else if (m.t === 'mcpConfigError') {
    flash(m.error || 'Could not update MCP settings.');
  } else if (m.t === 'mcpPing') {
    syncHubClock(m.serverNow);
    post({ t: 'mcpPong', reqId: m.reqId, page: pageInfo(pageId) });
  } else if (m.t === 'mcpCancel') {
    if (m.reqId) {
      cancelledMcpReqs.add(m.reqId);
      if (cancelledMcpReqs.size > 200) cancelledMcpReqs.delete(cancelledMcpReqs.values().next().value);
    }
  } else if (m.t === 'mcpCall') {
    executeMcpTool({
      tool: m.tool,
      args: m.args,
      pageId,
      hubBaseHref: BASE.href,
      expiresAt: m.expiresAt,
      getHubNow,
      isCancelled: () => cancelledMcpReqs.has(m.reqId),
      effectiveTools: m.effectiveTools,
      getPolicy: () => state.mcp,
      getTriageGroups: () => triage.list(),
      isOverlayActive: () => modalActive,
      enqueueMcpCapture,
      hide,
      onActivity: showMcpActivity,
    }).then(
      (result) => {
        if (!cancelledMcpReqs.has(m.reqId)) post({ t: 'mcpResult', reqId: m.reqId, ok: true, result });
      },
      (err) => {
        if (!cancelledMcpReqs.has(m.reqId)) post({ t: 'mcpResult', reqId: m.reqId, ok: false, error: err?.message || String(err) });
      },
    );
  } else if (m.t === 'chat') {
    hasReceivedChatSnapshot = true;
    chatJoined = true;
    joinRequested = false;
    if (typeof m.pageId === 'string' && m.pageId) pageId = m.pageId;
    syncHubClock(m.serverNow);
    const switched = state.chat && state.chat !== m.id;
    Object.assign(state, {
      chat: m.id,
      agent: m.agent,
      agents: m.agents,
      settings: m.settings,
      ready: m.ready,
      busy: m.busy,
      items: m.items,
      ...queueOf(m),
      ...(m.dictation !== undefined && { dictation: m.dictation }),
      ...(m.mcp !== undefined && { mcp: m.mcp }),
    });
    if (switched) {
      cancelDictation();
      clearLastInsertion();
      clearPendingTurn();
      stopActiveWatch();
    } else if (pendingTurn?.chatId === m.id) {
      // Connected again during a turn, whose card may have come in the meantime. A queued turn may have begun as well.
      const since = state.items.slice(pendingTurn.startIndex);
      const next = since.findIndex((x, i) => i > 0 && x.type === 'user');
      const card = since.slice(0, next < 0 ? undefined : next).find((x) => x.type === 'changes');
      if (m.busy && next < 0) pendingTurn.sawBusy = true;
      else if (card) claimTurnChanges(card);
      else clearPendingTurn();
    }
    reconcileFollowUps(m, switched);
    keep(sessionStorage, 'chat', m.id);
    renderLog();
    if (awaitingBootToast) {
      awaitingBootToast = false;
      if (isMinimized() && !m.busy && !pendingPermission() && lastTurnItems().length) showTurnCompletionToast(lastTurnItems()); // it ended during the reload
    }
    post({ t: 'git' });
    if (unsaved) unsaved = !post({ t: 'prefs', prefs });
    if (settings && !state.diagnostics) post({ t: 'diagnostics' }); // opened while there was no connection
    settings?.draw();
    mcpSheet?.draw();
  } else if (m.t === 'sourceResolved') {
    settleSourceReq(String(m.reqId), m);
  } else if (m.t === 'diagnostics') {
    state.diagnostics = m.diagnostics;
    settings?.draw();
  } else if (m.t === 'capturesPruned') {
    if (m.diagnostics) state.diagnostics = m.diagnostics;
    settings?.pruned(m);
  } else if (m.t === 'dictation') {
    state.dictation = m.dictation;
    settings?.draw();
  } else if (m.t === 'dictationConfigSaved') {
    state.dictation = m.dictation;
    dictationSheet?.saved();
    settings?.draw();
  } else if (m.t === 'dictationConfigError') {
    dictationSheet?.fail(m.error);
  } else if (m.t === 'item') {
    const isNew = m.i >= state.items.length;
    state.items[m.i] = m.item;
    if (isNew && m.item?.type === 'changes' && pendingTurn?.chatId === state.chat) claimTurnChanges(m.item); // first, so the card gets its bar
    if (isNew && state.items.length === 1) log.replaceChildren();
    if (m.item?.type === 'changes' && log.children[m.i]) {
      stick(() => replaceItemPreservingFocus(m.i, m.item));
    } else {
      const el = renderItem(m.item);
      stick(() => (log.children[m.i] ? log.children[m.i].replaceWith(el) : log.append(el)));
    }
  } else if (m.t === 'fileData') {
    const req = pendingFileReqs.get(m.requestId);
    pendingFileReqs.delete(m.requestId);
    if (!req) return;
    const u = uiFor(req.chatId, req.itemId);
    const item = state.chat === req.chatId ? state.items.find((x) => x.type === 'changes' && x.id === req.itemId) : null;
    const file = item?.files?.find((f) => f.path === m.path);
    if (!item || !file) return;
    const hunk = file.hunks?.[req.hunkIndex];
    if (!hunk) {
      const ed = u.editors.get(m.path);
      if (!ed) u.cardError = `${m.path}: ${HUNK_GONE}`;
      else if (!ed.saving) Object.assign(ed, { conflict: true, error: HUNK_GONE });
      rerenderChangeCard(req.itemId);
      return;
    }
    const extracted = extractHunkForEdit(m.content, hunk);
    if (!extracted.ok) {
      u.editors.delete(m.path);
      u.cardError = `${m.path}: Changed since this turn — reload or edit in your IDE.`;
      rerenderChangeCard(req.itemId);
      return;
    }
    u.cardError = null;
    u.saved.delete(m.path);
    u.editors.set(m.path, {
      hunkIndex: req.hunkIndex,
      originalHunkText: extracted.text,
      fileContent: m.content,
      fileHash: m.hash,
      draftText: extracted.text,
      loading: false,
      saving: false,
      error: null,
      conflict: false,
    });
    u.expanded.add(m.path);
    rerenderChangeCard(req.itemId, m.path);
  } else if (m.t === 'fileSaved') {
    const req = pendingFileReqs.get(m.requestId);
    pendingFileReqs.delete(m.requestId);
    const chatId = req?.chatId ?? state.chat;
    const itemId = m.itemId ?? req?.itemId;
    if (!itemId) return;
    const u = uiFor(chatId, itemId);
    u.editors.delete(m.path);
    u.cardError = null;
    u.saved.set(m.path, 'Saved');
    if (chatId === state.chat) rerenderChangeCard(itemId);
  } else if (m.t === 'revertDone') {
    const req = pendingFileReqs.get(m.requestId);
    pendingFileReqs.delete(m.requestId);
    const chatId = req?.chatId ?? state.chat;
    const itemId = m.itemId ?? req?.itemId;
    if (!itemId) return;
    const u = uiFor(chatId, itemId);
    u.reverting.delete('*');
    for (const p of m.paths ?? []) {
      u.reverting.delete(p);
      u.editors.delete(p);
      u.saved.delete(p);
    }
    u.cardError = null;
    if (chatId === state.chat) rerenderChangeCard(itemId);
  } else if (m.t === 'fileError') {
    const req = pendingFileReqs.get(m.requestId);
    pendingFileReqs.delete(m.requestId);
    const chatId = req?.chatId ?? state.chat;
    const itemId = m.itemId ?? req?.itemId;
    if (!itemId) return flash(m.text);
    const u = uiFor(chatId, itemId);
    if (req?.kind === 'revert') {
      u.reverting.delete('*');
      if (m.path) u.reverting.delete(m.path);
      else u.reverting.clear();
      u.cardError = m.text;
    } else if (m.path && u.editors.has(m.path)) {
      const ed = u.editors.get(m.path);
      ed.saving = false;
      ed.loading = false;
      ed.error = m.text;
      ed.conflict = m.code === 'conflict';
    } else {
      u.cardError = m.text;
    }
    if (chatId === state.chat) rerenderChangeCard(itemId);
  } else if (m.t === 'append') {
    state.items[m.i].text += m.text;
    stick(() => log.children[m.i]?.replaceWith(renderItem(state.items[m.i], log.children[m.i])));
  } else if (m.t === 'status') {
    if (pendingTurn?.chatId === state.chat) {
      if (m.busy) pendingTurn.sawBusy = true;
      else if (pendingTurn.sawBusy) clearPendingTurn(); // over, without edits. An idle status from before the turn does not count.
    }
    const ended = state.busy && !m.busy;
    if (ended) post({ t: 'git' });
    Object.assign(state, { busy: m.busy, ready: m.ready, settings: m.settings });
    // The hub told before this whether the queue goes on.
    if (ended && isMinimized() && !pendingPermission() && lastTurnItems().length) showTurnCompletionToast(lastTurnItems());
  } else if (m.t === 'queue') {
    Object.assign(state, queueOf(m));
    for (const { id } of m.queue) acceptFollowUp(id);
  } else if (m.t === 'queueStarted') {
    Object.assign(state, queueOf(m));
    acceptFollowUp(m.id);
    const meta = queuedVerifyMeta.get(m.id);
    queuedVerifyMeta.delete(m.id);
    if (editingQueued?.id === m.id) flash('That message was sent before the edit was saved.');
    if (!companion) trackTurn(meta?.target ?? null, new Set((meta?.triageRefs ?? []).map((r) => r.signature)), { interrupted: true });
  } else if (m.t === 'queueError') {
    const p = pendingEnqueues.get(m.id);
    if (p) restoreFollowUps([p], m.text);
    else flash(m.text);
  } else if (m.t === 'git') {
    state.repo = m.repo;
    renderRepo();
    if (Array.isArray(m.agents) && JSON.stringify(m.agents) !== JSON.stringify(state.agents)) {
      state.agents = m.agents;
      renderBar();
    }
  } else if (m.t === 'history') {
    if (!historyOpen || m.query !== search.value) return; // an answer to an older search
    chatList = m.chats;
    renderHistory();
  } else if (m.t === 'deleted' || m.t === 'undeleted') {
    if (m.t === 'deleted') removed.add(m.id);
    else removed.delete(m.id);
    if (m.t === 'deleted' && m.id === state.chat) {
      cancelDictation();
      clearLastInsertion();
      clearPendingTurn();
      stopActiveWatch({ finalize: false });
      if (pendingEnqueues.size) restoreFollowUps([...pendingEnqueues.values()], 'That chat was deleted. Your follow-up is back in the message box.');
      queuedVerifyMeta.clear();
      Object.assign(state, queueOf({}));
      keep(sessionStorage, 'activeChat', null);
      post({ t: 'new' });
    }
    if (historyOpen) renderHistory();
  } else if (m.t === 'prefs') applyPrefs(m.prefs);
  else if (m.t === 'gitStep') sheet?.step(m.text);
  else if (m.t === 'gitDone') {
    if (sheet) sheet.done(m.error);
    else if (m.error) {
      flash(m.error);
      renderRepo(); // the branch menu goes back to the real branch
    }
  }
  else if (m.t === 'error') flash(m.text);
  else if (m.t === 'attach') {
    if (main.hidden) setOpen(true);
    addDraft({ ...m.capture, thumb: m.capture.images[0], name: 'From app' });
  } else if (m.t === 'trigger') attempt(m.kind === 'clip' ? toggleClip : shoot);
  if (['chat', 'status', 'queue', 'queueStarted', 'queueError'].includes(m.t)) renderBar();
  if (['chat', 'status', 'queue', 'queueStarted', 'item'].includes(m.t)) {
    syncActiveChatFlag();
    syncAttention();
  }
}

// ---------- rendering ----------
function stick(change) {
  const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
  change();
  if (atEnd) log.scrollTop = log.scrollHeight;
}
const showEmpty = (text, hints) => {
  if (!state.items.length) {
    log.replaceChildren(h('div', { className: 'empty' },
      hints ? wordmark({ trail: true, decorative: true }) : null,
      h('p', { textContent: text }),
      hints ? shortcutHints() : null));
  }
};
const kbd = (combo) => h('span', { className: 'keys' }, ...keyLabels(combo, MAC).map((k) => h('kbd', { textContent: k })));
function shortcutHints() {
  const rows = [['screen', 'Screenshot'], ['region', 'Region'], ...(companion ? [] : [['pick', 'Pick element']]), ['clip', 'Clip'], ['dictate', 'Dictate']].map(([id, name]) => [name, prefs.keys[id]]);
  rows.push(['Send', prefs.send], ['New line', prefs.newline]);
  return h('dl', { className: 'hints' }, ...rows.filter(([, combo]) => combo).flatMap(([name, combo]) => [h('dt', { textContent: name }), h('dd', {}, kbd(combo))]));
}
function renderLog() {
  log.replaceChildren(...state.items.map((x) => renderItem(x)));
  showEmpty(companion ? 'Attach a screenshot of any window, then say what should change.' : 'Attach what you see, then say what should change.', true);
  log.scrollTop = log.scrollHeight;
}
function flash(text) {
  const el = h('p', { className: 'error', role: 'alert', textContent: text });
  chips.before(el);
  setTimeout(() => el.remove(), 7000);
}

function inline(text) {
  return text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^)\s]+\))/).map((part) => {
    const link = /^\[([^\]]+)\]\((\S+)\)$/.exec(part);
    if (link) return /^https?:/.test(link[2]) ? h('a', { href: link[2], target: '_blank', rel: 'noreferrer', textContent: link[1] }) : h('code', { textContent: link[1], title: link[2] });
    if (/^`.+`$/.test(part)) return h('code', { textContent: part.slice(1, -1) });
    if (/^\*\*.+\*\*$/.test(part)) return h('strong', { textContent: part.slice(2, -2), style: 'font-weight:600' });
    return part;
  });
}
// Builds nodes, never HTML, so nothing the agent quotes can run in the page.
function markdown(text) {
  return text.split(/(^```[^\n]*\n[\s\S]*?(?:^```[ \t]*$|$(?![\s\S])))/m).flatMap((part) => {
    if (part.startsWith('```')) return [h('pre', { textContent: part.replace(/^```[^\n]*\n/, '').replace(/\n?```\s*$/, '') })];
    return part.split(/\n{2,}/).filter((p) => p.trim()).map((p) => h('p', { style: 'white-space:pre-wrap' }, ...inline(p.replace(/^#+ /gm, '').trim())));
  });
}

function renderItem(item, old) {
  switch (item.type) {
    case 'user':
      return h('div', { className: 'user' },
        item.thumbs?.length ? h('div', { className: 'thumbs' }, ...item.thumbs.map((src) => h('img', { src, alt: 'Attached capture' }))) : null,
        item.text);
    case 'agent':
      return h('div', { className: 'agent' }, ...markdown(item.text));
    case 'thought':
      return h('details', { className: 'thought', open: old?.open ?? false }, h('summary', { textContent: 'Thinking' }), h('div', { textContent: item.text }));
    case 'tool': {
      const word = { completed: 'Done', failed: 'Failed', in_progress: 'Running' }[item.status] ?? 'Waiting';
      return h('div', { className: `tool ${item.status}` }, `${word}: `, h('b', { textContent: item.title }), item.files?.length && !item.files.some((f) => item.title.includes(f)) ? ` ${item.files.join(', ')}` : null);
    }
    case 'plan':
      return h('div', { className: 'plan' }, ...item.entries.map((e) => h('div', { textContent: `${e.status === 'completed' ? '✓' : '○'} ${e.text}` })));
    case 'permission': {
      const chosen = item.options.find((o) => o.id === item.answer);
      return h('div', { className: item.answer ? 'ask done' : 'ask' },
        h('strong', { textContent: item.title }),
        item.detail ? h('pre', { textContent: item.detail }) : null,
        item.answer
          ? h('div', { textContent: chosen?.name ?? 'Cancelled' })
          : h('div', { className: 'row' }, ...item.options.map((o) => h('button', {
            type: 'button', className: o.kind === 'allow_once' ? 'btn main' : 'btn', textContent: o.name, onclick: () => post({ t: 'answer', id: item.id, option: o.id }),
          }))));
    }
    case 'notice':
      return h('div', { className: 'notice', style: 'white-space:pre-wrap' }, ...inline(item.text));
    case 'changes':
      return renderChanges(item);
    default:
      return h('div', { className: 'error', textContent: item.text });
  }
}

function replaceItemPreservingFocus(index, item, focusEditPath = null) {
  const oldEl = log.children[index];
  let savedFocus = null;
  const active = shadow.activeElement;
  if (oldEl && active?.tagName === 'TEXTAREA' && active.dataset.editPath && oldEl.contains(active)) {
    savedFocus = {
      path: active.dataset.editPath,
      start: active.selectionStart,
      end: active.selectionEnd,
      scrollTop: active.scrollTop,
    };
  }
  const verifyAction = oldEl?.contains(active) ? active.dataset.verifyAction : null;
  const nextEl = renderItem(item);
  if (oldEl) oldEl.replaceWith(nextEl);
  else log.append(nextEl);
  if (verifyAction) nextEl.querySelector(`button[data-verify-action="${verifyAction}"]:not(:disabled)`)?.focus({ preventScroll: true });
  const targetPath = focusEditPath ?? savedFocus?.path;
  if (targetPath) {
    const ta = [...nextEl.querySelectorAll('textarea[data-edit-path]')].find((el) => el.dataset.editPath === targetPath);
    if (ta) {
      ta.focus({ preventScroll: true });
      if (savedFocus && savedFocus.path === targetPath) {
        ta.setSelectionRange(savedFocus.start, savedFocus.end);
        ta.scrollTop = savedFocus.scrollTop;
      }
    }
  }
}

function rerenderChangeCard(itemId, focusEditPath = null) {
  const i = state.items.findIndex((x) => x.type === 'changes' && x.id === itemId);
  if (i < 0) return;
  replaceItemPreservingFocus(i, state.items[i], focusEditPath);
}

function syncChangeCards() {
  const off = state.busy || ws?.readyState !== 1;
  for (const card of log.querySelectorAll('.changes[data-item-id]')) {
    const itemId = card.dataset.itemId;
    const item = state.items.find((x) => x.type === 'changes' && x.id === itemId);
    if (!item) continue;
    const u = uiFor(state.chat, itemId);
    for (const btn of card.querySelectorAll('button[data-changes-action]')) {
      const action = btn.dataset.changesAction;
      const p = btn.dataset.path;
      if (action === 'revert-all') {
        const anyLeft = item.files.some((f) => !f.submodule && !(item.reverted ?? []).includes(f.path));
        btn.disabled = off || item.shared || item.filesTruncated || u.reverting.size > 0 || u.editors.size > 0 || !anyLeft;
      } else if (action === 'revert-file') {
        const isRev = (item.reverted ?? []).includes(p);
        btn.disabled = off || item.shared || isRev || u.reverting.has('*') || u.reverting.has(p) || u.editors.has(p);
      } else if (action === 'edit-hunk') {
        btn.disabled = off || u.reverting.has('*') || u.reverting.has(p) || u.editors.has(p);
      } else if (action === 'save-hunk') {
        const ed = u.editors.get(p);
        btn.disabled = off || !ed || ed.saving || ed.conflict;
      } else if (action === 'reload-hunk') {
        btn.disabled = off;
      }
    }
    syncVerifyCard(itemId);
  }
}

function requestHunkEdit(item, filePath, hunkIndex) {
  const u = uiFor(state.chat, item.id);
  const requestId = nextFileReqId();
  pendingFileReqs.set(requestId, { chatId: state.chat, itemId: item.id, path: filePath, hunkIndex, kind: 'read' });
  u.cardError = null;
  if (!post({ t: 'fileRead', requestId, itemId: item.id, path: filePath })) {
    pendingFileReqs.delete(requestId);
    u.cardError = 'Not connected to the ScreenSquire hub.';
    rerenderChangeCard(item.id);
  }
}

function saveHunkEdit(item, file, ed) {
  const hunk = file.hunks[ed.hunkIndex];
  if (!hunk) return;
  const spliced = applyHunkEdit(ed.fileContent, hunk, ed.draftText);
  if (!spliced.ok) {
    ed.conflict = true;
    ed.error = 'This hunk changed — copy your text or Reload/Cancel.';
    rerenderChangeCard(item.id);
    return;
  }
  const requestId = nextFileReqId();
  ed.saving = true;
  ed.error = null;
  pendingFileReqs.set(requestId, { chatId: state.chat, itemId: item.id, path: file.path, hunkIndex: ed.hunkIndex, kind: 'write' });
  if (!post({ t: 'fileWrite', requestId, itemId: item.id, path: file.path, content: spliced.content, hash: ed.fileHash })) {
    pendingFileReqs.delete(requestId);
    ed.saving = false;
    ed.error = 'Not connected to the ScreenSquire hub.';
    rerenderChangeCard(item.id);
    return;
  }
  rerenderChangeCard(item.id);
}

function requestRevert(item, paths) {
  const u = uiFor(state.chat, item.id);
  const requestId = nextFileReqId();
  u.cardError = null;
  if (paths) paths.forEach((p) => u.reverting.add(p));
  else u.reverting.add('*');
  pendingFileReqs.set(requestId, { chatId: state.chat, itemId: item.id, path: paths?.length === 1 ? paths[0] : undefined, kind: 'revert' });
  const msg = paths ? { t: 'revertTurn', requestId, itemId: item.id, paths } : { t: 'revertTurn', requestId, itemId: item.id };
  if (!post(msg)) {
    pendingFileReqs.delete(requestId);
    u.reverting.clear();
    u.cardError = 'Not connected to the ScreenSquire hub.';
  }
  rerenderChangeCard(item.id);
}

function renderHunkEditor(item, file, ed, { canReload }) {
  const off = state.busy || ws?.readyState !== 1;
  const cancel = () => {
    uiFor(state.chat, item.id).editors.delete(file.path);
    rerenderChangeCard(item.id);
  };
  const ta = h('textarea', {
    value: ed.draftText,
    'aria-label': `Edit ${file.path} hunk ${ed.hunkIndex + 1}`,
    oninput: () => {
      ed.draftText = ta.value;
    },
    onkeydown: (e) => {
      if ((e.metaKey || e.ctrlKey) && (e.key === 'Enter' || e.key.toLowerCase() === 's')) {
        e.preventDefault();
        if (!ed.saving && !ed.conflict) saveHunkEdit(item, file, ed);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        cancel();
      }
    },
  });
  ta.dataset.editPath = file.path;
  const saveBtn = h('button', {
    type: 'button',
    className: 'btn main',
    textContent: ed.saving ? 'Saving…' : 'Save',
    disabled: off || ed.saving || ed.conflict,
    onclick: () => saveHunkEdit(item, file, ed),
  });
  saveBtn.dataset.changesAction = 'save-hunk';
  saveBtn.dataset.path = file.path;
  const cancelBtn = h('button', { type: 'button', className: 'btn', textContent: 'Cancel', onclick: cancel });
  let reloadBtn = null;
  if (ed.conflict && canReload) {
    reloadBtn = h('button', {
      type: 'button',
      className: 'btn',
      textContent: 'Reload',
      disabled: off,
      onclick: () => requestHunkEdit(item, file.path, ed.hunkIndex),
    });
    reloadBtn.dataset.changesAction = 'reload-hunk';
    reloadBtn.dataset.path = file.path;
  }
  return h('div', { className: 'chg-edit' },
    ta,
    ed.error ? h('div', { className: 'error', role: 'alert', textContent: ed.error }) : null,
    h('div', { className: 'row' }, saveBtn, reloadBtn, cancelBtn));
}

function renderChanges(item) {
  const u = uiFor(state.chat, item.id);
  const off = state.busy || ws?.readyState !== 1;
  const revertedSet = new Set(item.reverted ?? []);
  const totalFiles = item.totalFiles ?? item.files.length;
  const totalAdd = item.totalAdditions ?? item.files.reduce((a, f) => a + (f.additions ?? 0), 0);
  const totalDel = item.totalDeletions ?? item.files.reduce((a, f) => a + (f.deletions ?? 0), 0);
  const anyRevertible = item.files.some((f) => !f.submodule && !revertedSet.has(f.path));

  const revertAllBtn = h('button', {
    type: 'button',
    className: 'btn',
    textContent: u.reverting.has('*') ? 'Reverting…' : 'Revert all',
    disabled: off || item.shared || item.filesTruncated || u.reverting.size > 0 || u.editors.size > 0 || !anyRevertible,
    onclick: () => requestRevert(item, null),
  });
  revertAllBtn.dataset.changesAction = 'revert-all';

  const fileRows = item.files.map((file) => {
    const isReverted = revertedSet.has(file.path);
    const ed = u.editors.get(file.path);
    const canEdit = !file.risky && !file.binary && !file.symlink && !file.submodule && !file.truncated && file.status !== 'D' && !isReverted;
    // Not while saving: the updated card arrives before `fileSaved`, and the user's own edit is no conflict.
    if (ed && !ed.saving) {
      const curHunk = file.hunks?.[ed.hunkIndex];
      let problem = null;
      if (!curHunk) problem = `${HUNK_GONE} Copy your text, then Cancel.`;
      else if (!canEdit) problem = 'This file can no longer be edited here. Copy your text, then Cancel.';
      else if (hunkNewSideText(curHunk) !== ed.originalHunkText) problem = 'This hunk changed — copy your text or Reload/Cancel.';
      if (problem) Object.assign(ed, { conflict: true, error: problem });
    }

    const savedLabel = u.saved.get(file.path);
    const tag = isReverted
      ? h('span', { className: 'chg-tag', textContent: 'reverted' })
      : savedLabel
        ? h('span', { className: 'chg-tag ok', textContent: savedLabel })
        : file.risky
          ? h('span', { className: 'chg-tag', textContent: 'secret' })
          : file.submodule
            ? h('span', { className: 'chg-tag', textContent: 'Submodule: not reverted' })
            : file.binary
              ? h('span', { className: 'chg-tag', textContent: 'binary' })
              : h('span', { className: 'changes-counts' },
                  file.additions ? h('span', { className: 'c-add', textContent: `+${file.additions}` }) : null,
                  file.deletions ? h('span', { className: 'c-del', textContent: `−${file.deletions}` }) : null);

    let revertFileBtn = null;
    if (!item.shared && !file.submodule && !isReverted) {
      revertFileBtn = h('button', {
        type: 'button',
        className: 'btn',
        textContent: u.reverting.has(file.path) ? 'Reverting…' : 'Revert',
        disabled: off || u.reverting.has('*') || u.reverting.has(file.path) || u.editors.has(file.path),
        onclick: (e) => {
          e.preventDefault();
          e.stopPropagation();
          requestRevert(item, [file.path]);
        },
      });
      revertFileBtn.dataset.changesAction = 'revert-file';
      revertFileBtn.dataset.path = file.path;
    }

    const bodyNodes = [];
    let editorShown = false;
    if (file.risky) bodyNodes.push(h('div', { className: 'chg-msg', textContent: 'Diff hidden because this file may contain secrets.' }));
    else if (file.submodule) bodyNodes.push(h('div', { className: 'chg-msg', textContent: 'Submodule: not reverted.' }));
    else if (file.binary) bodyNodes.push(h('div', { className: 'chg-msg', textContent: 'Binary file — diff not shown.' }));
    else if (!file.hunks?.length && !file.truncated) bodyNodes.push(h('div', { className: 'chg-msg', textContent: 'No text changes.' }));
    else {
      file.hunks.forEach((hunk, hunkIdx) => {
        const isEditingThis = ed && ed.hunkIndex === hunkIdx;
        let editBtn = null;
        if (canEdit && !isEditingThis) {
          editBtn = h('button', {
            type: 'button',
            className: 'btn',
            textContent: 'Edit',
            disabled: off || u.reverting.has('*') || u.reverting.has(file.path) || u.editors.has(file.path),
            onclick: () => requestHunkEdit(item, file.path, hunkIdx),
          });
          editBtn.dataset.changesAction = 'edit-hunk';
          editBtn.dataset.path = file.path;
        }
        const hunkHead = h('div', { className: 'chg-hunk-head' }, h('span', { textContent: hunk.header, title: hunk.header }), editBtn);

        let hunkContent;
        if (isEditingThis) {
          hunkContent = renderHunkEditor(item, file, ed, { canReload: canEdit });
          editorShown = true;
        } else {
          hunkContent = h('pre', { className: 'chg-lines' }, ...hunk.lines.map((l) =>
            h('div', {
              className: l.kind === '+' ? 'l-add' : l.kind === '-' ? 'l-del' : '',
              textContent: `${l.kind}${l.text}`,
            })));
        }
        bodyNodes.push(h('div', { className: 'chg-hunk' }, hunkHead, hunkContent));
      });
      if (file.truncated) {
        bodyNodes.push(h('div', { className: 'chg-msg', textContent: 'Diff truncated — open in your editor to view or edit the full file.' }));
      }
    }
    // Its hunk is gone, but the draft must stay visible and closable.
    if (ed && !editorShown) bodyNodes.push(renderHunkEditor(item, file, ed, { canReload: false }));

    const details = h('details', {
      className: 'chg-file',
      open: u.expanded.has(file.path),
      ontoggle: () => {
        if (details.open) u.expanded.add(file.path);
        else u.expanded.delete(file.path);
      },
    },
    h('summary', {},
      h('span', { className: 'chg-st', textContent: file.status }),
      h('span', { className: 'chg-path', textContent: file.path, title: file.path }),
      tag,
      revertFileBtn),
    h('div', { className: 'chg-body' }, ...bodyNodes));
    return details;
  });

  const v = verifyStore.get(`${state.chat}:${item.id}`);
  const moreCount = item.filesTruncated ? totalFiles - item.files.length : 0;
  const card = h('div', { className: 'changes' },
    h('div', { className: 'changes-head' },
      h('strong', { textContent: `${totalFiles} ${totalFiles === 1 ? 'file' : 'files'} changed` }),
      h('span', { className: 'changes-counts' },
        totalAdd ? h('span', { className: 'c-add', textContent: `+${totalAdd}` }) : null,
        totalDel ? h('span', { className: 'c-del', textContent: `−${totalDel}` }) : null),
      revertAllBtn),
    v ? createVerifyBar(v, {
      onAttachErrors: () => attachVerifyErrors(item, v),
      onCompare: () => compareTarget(item, v),
      onRecapture: () => recaptureTarget(item, v),
    }, { off }) : null,
    item.shared ? h('div', { className: 'changes-note', textContent: 'Includes changes from another chat — revert disabled.' }) : null,
    u.cardError ? h('div', { className: 'changes-err', role: 'alert', textContent: u.cardError }) : null,
    ...fileRows,
    moreCount > 0 ? h('div', { className: 'changes-note', textContent: `and ${moreCount} more ${moreCount === 1 ? 'file' : 'files'} — Revert all is disabled when the list is incomplete.` }) : null);
  card.dataset.itemId = item.id;
  return card;
}

function pick(label, options, value, onchange, disabled) {
  const el = h('select', { title: label, 'aria-label': label, disabled, onchange: () => onchange(el.value) }, ...options.map((o) => h('option', { value: o.value, textContent: o.name })));
  el.value = value;
  return el;
}
function renderBar() {
  const connected = ws?.readyState === 1;
  const lists = [pick('Agent', state.agents, state.agent, (v) => post({ t: 'new', agent: v }), state.busy || !connected)];
  for (const id of ['model', 'mode']) {
    const s = state.settings.find((x) => x.id === id);
    if (s) lists.push(pick(s.name, s.options, s.value, (value) => post({ t: 'set', id, value }), state.busy || !connected));
  }
  picks.replaceChildren(...lists);
  sendBtn.replaceChildren(icon(state.busy ? 'queue' : 'send'));
  sendBtn.title = state.busy ? 'Queue follow-up' : 'Send';
  sendBtn.setAttribute('aria-label', sendBtn.title);
  updateSendBtn();
  if (!state.busy && shadow.activeElement === stopBtn) input.focus({ preventScroll: true }); // it is about to go
  stopBtn.hidden = !state.busy;
  stopBtn.disabled = !connected;
  renderQueue();
  fab.classList.toggle('busy', state.busy);
  renderRepo();
  syncChangeCards();
}

// ---------- git ----------
let sheet = null; // the open branch or commit form
function renderRepo() {
  const { repo } = state;
  repoBar.hidden = !repo;
  if (!repo) return;
  const off = state.busy || ws?.readyState !== 1;
  const options = repo.branches.map((b) => ({ value: b.name, name: b.usedIn ? `${b.name} (open in ${b.usedIn})` : b.name }));
  if (!repo.branches.some((b) => b.name === repo.branch)) options.unshift({ value: '', name: repo.branch ?? 'No branch' });
  options.push({ value: '+', name: 'New branch…' }); // recognised by position, since "+" is a legal branch name
  const menu = pick('Branch', options, repo.branches.some((b) => b.name === repo.branch) ? repo.branch : '', (name) => {
    if (menu.selectedIndex === options.length - 1) {
      menu.value = repo.branch ?? '';
      return newBranch();
    }
    if (post({ t: 'branch', name })) menu.disabled = true;
  }, off);
  repo.branches.forEach((b, i) => {
    if (b.usedIn) menu.options[i + options.length - 1 - repo.branches.length].disabled = true;
  });
  const n = repo.files.length;
  const canPush = Boolean(repo.remote && repo.ahead);
  const target = repo.remoteLabel ?? (repo.remote ? `${repo.remote}/${repo.branch ?? ''}` : repo.branch);
  const aheadNote = canPush && n ? ` (${plural(repo.ahead, 'commit')} ready to push)` : '';
  const commitTitle = !repo.branch ? 'No branch is checked out'
    : !repo.remote ? `Commit locally on ${repo.branch}`
      : n || !canPush ? `Commit or push to ${target}${aheadNote}` : `Push ${plural(repo.ahead, 'commit')} to ${target}`;
  const commit = h('button', { type: 'button', className: 'btn', disabled: off || !repo.branch || (!n && !canPush), title: commitTitle, onclick: openCommit },
    icon('commit'), n || !canPush ? `Commit${n ? ` (${n})` : ''}` : `Push (${repo.ahead})`);
  repoBar.replaceChildren(menu, commit);
}

function openSheet(title, submitText, onsubmit, ...content) {
  sheet?.close();
  const problem = h('p', { className: 'error', role: 'alert', hidden: true });
  const go = h('button', { type: 'submit', className: 'btn main', textContent: submitText });
  const form = h('form', {
    className: 'sheet',
    onsubmit: (e) => {
      e.preventDefault();
      problem.hidden = true;
      if (go.disabled) return;
      if (!onsubmit()) return me.done('Not connected to the hub.');
      go.disabled = true;
      me.step('Working…');
    },
  }, h('header', {}, title, button('close', 'Close', () => me.close())), ...content, problem, go);
  const me = {
    go,
    label: submitText,
    step: (text) => (go.textContent = text),
    close: () => {
      form.remove();
      if (sheet === me) sheet = null;
    },
    done: (error) => {
      if (!error) return me.close();
      problem.textContent = error;
      problem.hidden = false;
      go.disabled = false;
      go.textContent = me.label;
    },
  };
  sheet = me;
  chatBox.append(form);
  return me;
}

function newBranch() {
  const field = h('input', { type: 'text', required: true, 'aria-label': 'New branch name', placeholder: 'new-branch-name', autocomplete: 'off', spellcheck: false });
  openSheet('New branch', 'Create and switch', () => post({ t: 'branch', name: field.value.trim(), create: true }),
    h('p', { textContent: `Starts from ${state.repo.branch ?? 'the current commit'}. Uncommitted changes come along.` }), field, h('div', { style: 'flex:1' }));
  field.focus();
}

function openCommit() {
  const { repo } = state;
  const word = (s) => (s === '??' || s.includes('A') ? 'new' : s.includes('D') ? 'deleted' : s.includes('U') ? 'conflict' : 'changed');
  const boxes = repo.files.map((f) => h('input', { type: 'checkbox', checked: !f.risky, value: f.path, onchange: () => update() }));
  const list = h('div', { className: 'files' }, ...repo.files.map((f, i) => h('label', {}, boxes[i], f.path, h('span', { textContent: f.risky ? 'may hold secrets' : word(f.status) }))));
  const message = h('textarea', { 'aria-label': 'Commit message', placeholder: 'Message (leave empty and AI writes it)' });
  const chosen = () => boxes.filter((b) => b.checked).map((b) => b.value);
  const upstream = `${repo.remote}/${repo.branch}`;
  const pushBox = boxes.length && repo.remote ? h('input', { type: 'checkbox', checked: true, onchange: () => update() }) : null;
  const aheadNote = pushBox && repo.ahead > 0 ? h('p', { className: 'commit-note' }) : null;
  const wantsPush = () => Boolean(repo.remote && (pushBox ? pushBox.checked : true));
  const content = boxes.length
    ? [list, message,
      pushBox
        ? h('label', { className: 'field-check' }, pushBox, `Push to ${upstream}`)
        : h('p', { className: 'commit-note', textContent: 'No remote configured. Commits stay local.' }),
      ...(aheadNote ? [aheadNote] : [])]
    : [h('p', { style: 'flex:1', textContent: `Everything is committed. ${repo.ahead === 1 ? '1 commit has' : `${repo.ahead} commits have`} not been pushed to ${repo.remote} yet.` })];
  const me = openSheet(repo.remote ? `Commit to ${repo.remoteLabel ?? upstream}` : `Commit on ${repo.branch}`, '',
    () => post({ t: 'commit', paths: chosen(), message: message.value, push: wantsPush() }), ...content);
  function update() {
    const n = chosen().length;
    const filesWord = plural(n, 'file');
    const wantPush = wantsPush();
    const canPush = wantPush && repo.ahead > 0;
    if (aheadNote) {
      aheadNote.hidden = !wantPush;
      aheadNote.textContent = `${plural(repo.ahead, 'earlier commit')} ${n > 0 ? 'will also be pushed' : 'ready to push'}.`;
    }
    if (n > 0) me.label = wantPush ? `Commit ${filesWord} and push to ${upstream}` : `Commit ${filesWord} on ${repo.branch}`;
    else me.label = canPush ? `Push ${plural(repo.ahead, 'commit')} to ${upstream}` : 'Select files to commit';
    me.go.textContent = me.label;
    me.go.disabled = !n && !canPush;
  }
  update();
  (boxes.length ? message : me.go).focus();
}

const isRedaction = (stroke) => stroke.tool === 'redact';
const markedAs = (strokes) => [strokes.every(isRedaction) ? null : 'Annotated', strokes.some(isRedaction) ? 'Redacted' : null].filter(Boolean).join(' · ');
function renderChips() {
  updateSendBtn();
  chips.hidden = !state.drafts.length;
  chips.replaceChildren(...state.drafts.map((d) => {
    const remove = button('close', 'Remove attachment', () => {
      state.drafts = state.drafts.filter((x) => x !== d);
      renderChips();
    }, 'x');
    const mark = canAnnotate(d) ? button('annotate', 'Annotate screenshot', () => attempt(() => annotate(d)), 'x mark') : null;
    const note = d.context?.pickedElement?.note;
    return h('div', { className: mark ? 'chip can-mark' : 'chip' },
      h('button', { type: 'button', title: note ? `Note: ${note}` : 'See the data sent with this', onclick: () => preview(d) },
        h('img', { src: d.thumb ?? '', alt: '' }),
        h('span', { textContent: d.name }),
        d.annotations?.length ? h('span', { className: 'marked', textContent: markedAs(d.annotations) }) : null,
        note ? h('span', { className: 'noted', textContent: 'Note' }) : null),
      mark, remove);
  }));
}
const MAX_DRAFTS = 10;
const DRAFTS_FULL = 'Up to 10 attachments per message.';
// Says whether it was added.
function addDraft(d) {
  if (main.hidden) setOpen(true); // taken with a shortcut while the chat was closed
  if (state.drafts.length >= MAX_DRAFTS) {
    flash(DRAFTS_FULL);
    return false;
  }
  state.drafts.push(d);
  resolveDraftSource(d);
  renderChips();
  if (!main.hidden) input.focus();
  return true;
}
// For the preview only: the hub resolves the source again when the message is sent.
async function resolveDraftSource(d) {
  const source = d.context?.pickedElement?.source;
  const answer = source && (await resolveSourceViaHub({ source }));
  if (!answer || !state.drafts.includes(d)) return;
  for (const context of [d.context, d.baseContext]) {
    if (!context?.pickedElement) continue;
    if (answer.source) context.pickedElement.source = answer.source;
    else delete context.pickedElement.source;
  }
  if (activePreview?.draft === d) activePreview.refresh();
}
const canAnnotate = (d) => d.images?.length === 1; // a clip has several frames
const captureScaleOf = (d) => Math.max(1, d.context?.viewport?.scale ?? devicePixelRatio ?? 1);
// Says whether the user confirmed. `options` are those of annotateImage().
async function annotate(d, options = {}) {
  // Kept on the draft only; send() picks the fields that leave the page.
  if (!d.baseImage) Object.assign(d, { baseImage: d.images[0], baseThumb: d.thumb, baseContext: structuredClone(d.context ?? {}), annotations: [] });
  const res = await inOverlay(() => annotateImage({
    root, baseImage: d.baseImage, baseThumb: d.baseThumb, initialAnnotations: d.annotations, captureScale: captureScaleOf(d), ...options,
  }));
  if (res) {
    const { annotations, width, height } = res;
    Object.assign(d, { images: [res.image], thumb: res.thumb, annotations, imageSize: { width, height } });
    const areas = annotations.filter(isRedaction).map(({ points: [[x1, y1], [x2, y2]] }) => [Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1)]);
    // Always from the original, so that a redaction taken back brings its data back.
    d.context = areas.length
      ? scrubRedactedContext(d.baseContext, areas, { imageWidth: width, imageHeight: height, matchesPage: d.matchesPage, focusedBox: d.focusedBox })
      : structuredClone(d.baseContext);
    if (annotations.length) {
      const tools = {};
      for (const { tool } of annotations) tools[tool] = (tools[tool] ?? 0) + 1;
      const callouts = annotations.filter((s) => s.tool === 'callout').map(({ label }, i) => ({ number: i + 1, label: label.trim() }));
      d.context.annotations = { count: annotations.length, tools, ...(callouts.length && { callouts }) };
    }
    renderChips();
  }
  if (!main.hidden) input.focus();
  return Boolean(res);
}
// A new capture of something the user had redacted. What was hidden can have moved, so it is only attached once they have
// checked the redactions. Says whether it was.
async function reviewRedactions(d, strokes) {
  if (state.drafts.length >= MAX_DRAFTS) {
    flash(DRAFTS_FULL);
    return false;
  }
  const options = { initialTool: 'redact', initialAnnotations: strokes, notice: 'Review and adjust redaction positions, then click Done to attach.' };
  return (await annotate(d, options)) && addDraft(d);
}
let activePreview = null; // { draft, sheet, refresh }
function preview(d) {
  const mark = canAnnotate(d) ? button('annotate', 'Annotate screenshot', async () => {
    await attempt(() => annotate(d));
    if (!sheet.isConnected) return;
    close();
    preview(d); // with the new annotation data
  }) : null;
  const path = h('span', { className: 'preview-src-path' });
  const copy = copyControl(path, 'preview-copy-msg');
  const bar = h('div', { className: 'preview-src' }, path, h('div', { className: 'preview-src-actions' }, copy.message, copy.button));
  const note = h('div', { className: 'preview-note' });
  const data = h('pre', { tabIndex: 0 });
  const sheet = h('div', { className: 'sheet' },
    h('header', {}, 'Data sent with this capture', h('div', { className: 'row' }, mark, button('close', 'Close', close))),
    note, bar, data);
  function close() {
    sheet.remove();
    if (activePreview?.sheet === sheet) activePreview = null;
  }
  function refresh() {
    const source = d.context?.pickedElement?.source;
    // Until the hub has answered, the line can be that of the transformed code, so it is left out.
    path.textContent = path.title = source?.rawUrl ? formatSourceHint(source) : formatSourceLocation(source);
    bar.hidden = !path.textContent;
    note.textContent = d.context?.pickedElement?.note ?? '';
    note.hidden = !note.textContent;
    data.textContent = JSON.stringify(d.context, null, 2);
  }
  refresh();
  activePreview = { draft: d, sheet, refresh };
  chatBox.append(sheet);
}

// ---------- preferences and shortcuts ----------
const systemDark = matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  const theme = prefs.theme === 'system' ? (systemDark.matches ? 'dark' : 'light') : prefs.theme;
  root.dataset.theme = theme;
  const page = host.ownerDocument;
  if (companion || page !== document) page.documentElement.style.background = theme === 'dark' ? '#090c13' : '#edf3fa';
}
systemDark.addEventListener('change', applyTheme);

function applyPrefs(next) {
  prefs = cleanPrefs(next);
  keep(localStorage, 'prefs', JSON.stringify(prefs));
  applyTheme();
  const targets = {
    screen: [screenBtn, 'Attach a screenshot'],
    region: [regionBtn, 'Drag over part of the screen'],
    pick: [pickBtn, 'Pick a page element'],
    clip: [clipBtn, 'Record up to a minute'],
    dictate: [micBtn, 'Dictate with your voice — right-click to choose microphone'],
  };
  for (const [id, [el, title]] of Object.entries(targets)) {
    const combo = prefs.keys[id];
    el.title = combo ? `${title} (${keyLabels(combo, MAC).join(MAC ? '' : '+')})` : title;
  }
  triage.sync();
  updateFabLabel();
  if (!state.items.length && ws?.readyState === 1) renderLog();
  settings?.draw();
  layout.sync(); // after the settings, which draw the saved size and not the one being dragged
  updateDockBtn();
}
function savePrefs(change) {
  applyPrefs({ ...prefs, ...change });
  unsaved = !post({ t: 'prefs', prefs });
}

let listening = null; // the settings row waiting for a key press
const RUN = {
  screen: () => attempt(shoot),
  region: () => attempt(shootRegion),
  pick: () => !companion && attempt(shootElement),
  clip: () => attempt(toggleClip),
  dictate: () => toggleDictation({ fromShortcut: true }),
  chat: () => !companion && host.ownerDocument === document && !clip && setOpen(main.hidden),
};
let modalActive = false; // an overlay is open: shortcuts are swallowed, not run
async function inOverlay(run) {
  modalActive = true;
  syncFabToast();
  try {
    return await run();
  } finally {
    modalActive = false;
    syncFabToast();
  }
}
// On the window and first in line, so shortcuts work with the chat closed and the app does not also react.
function onShortcut(e) {
  const combo = comboOf(e);
  const id = !listening && combo && Object.keys(ACTIONS).find((k) => prefs.keys[k] === combo);
  if (!listening && !id) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  if (listening) {
    if (combo) listening(combo);
  } else if (!modalActive && !e.repeat) RUN[id]();
}

// A button loses the focus while it is disabled. Gives it back, unless the user went elsewhere.
function refocus(el) {
  const page = host.ownerDocument;
  if (!page.activeElement || page.activeElement === page.body) el?.focus();
}

function formatBytes(bytes) {
  const units = ['B', 'KB', 'MB', 'GB'];
  let n = bytes;
  let u = 0;
  while (n >= 1024 && u < units.length - 1) {
    n /= 1024;
    u++;
  }
  return `${u && n < 10 ? n.toFixed(1) : Math.round(n)} ${units[u]}`;
}

function describePrune(r) {
  if (r.skippedReason === 'unsafe_path') return 'Pruning skipped: .screensquire/captures is not a real directory.';
  if (r.skippedReason === 'unreadable') return 'Pruning skipped: could not read .screensquire/captures.';
  if (r.removedCount > 0) {
    const failed = r.failedCount > 0 ? ` Could not remove ${plural(r.failedCount, 'capture')}.` : '';
    const kept = r.overLimit && r.protectedCount > 0 ? ` Still over the limit: ${plural(r.protectedCount, 'capture')} protected.` : '';
    return `Removed ${plural(r.removedCount, 'capture')} (${formatBytes(r.freedBytes)} freed).${failed}${kept}`;
  }
  if (r.failedCount > 0) return `Could not remove ${plural(r.failedCount, 'capture')}.`;
  if (r.overLimit) return `At limit (${plural(r.protectedCount, 'capture')} protected by active chats, Undo, or because they are less than 5 minutes old).`;
  return 'Nothing to prune.';
}

let helpTipSeq = 0;
function createHelpTips(container) {
  const openTips = new Set();
  const closeTips = (except = null) => {
    for (const wrap of [...openTips]) {
      if (wrap === except) continue;
      delete wrap.dataset.open;
      wrap.querySelector('.help-btn')?.setAttribute('aria-expanded', 'false');
      openTips.delete(wrap);
    }
  };
  container.addEventListener('click', (e) => {
    if (!e.composedPath().some((n) => n?.classList?.contains?.('help-wrap'))) closeTips();
  });
  container.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && openTips.size) {
      e.preventDefault();
      e.stopPropagation();
      closeTips();
    }
  });
  const helpTip = (label, paragraphs) => {
    const tipId = `ss-tip-${++helpTipSeq}`;
    const btn = h('button', {
      type: 'button',
      className: 'help-btn',
      'aria-label': `Help: ${label}`,
      'aria-describedby': tipId,
      'aria-expanded': 'false',
      onclick: (e) => {
        e.stopPropagation();
        const isOpen = 'open' in wrap.dataset;
        closeTips(isOpen ? null : wrap);
        if (isOpen) {
          delete wrap.dataset.open;
          btn.setAttribute('aria-expanded', 'false');
          openTips.delete(wrap);
        } else {
          wrap.dataset.open = '';
          btn.setAttribute('aria-expanded', 'true');
          openTips.add(wrap);
        }
      },
    }, icon('help'));
    const tip = h('div', { id: tipId, role: 'tooltip', className: 'tooltip' },
      h('div', { className: 'tooltip-box' }, ...paragraphs.map((parts) => h('p', {}, ...parts))));
    const wrap = h('span', { className: 'help-wrap' }, btn, tip);
    return wrap;
  };
  return { helpTip, closeTips, openTips };
}

function mcpStateOrDefault() {
  if (state.mcp) return state.mcp;
  return { ...resolveEffectiveMcp({ user: DEFAULT_MCP }), endpoint: new URL('mcp', BASE).href, connectedPages: companion ? 0 : 1, damaged: false };
}

function openSettings() {
  micMenu?.close();
  mcpSheet?.close();
  settings?.close();
  const sizeText = h('span', { 'data-panel-size': '' });
  const resetSizeBtn = h('button', {
    type: 'button', className: 'btn', 'data-id': 'reset-size', textContent: 'Reset size',
    onclick: () => savePrefs({ panel: { ...DEFAULT_PREFS.panel, mode: prefs.panel.mode } }),
  });
  const formatSize = (eff, mode) => (mode === 'floating' ? `${eff.width} × ${eff.height} px` : `${eff.width} px wide`);
  const isDefaultSize = (p) => ['width', 'height', 'dockWidth'].every((k) => p[k] === DEFAULT_PREFS.panel[k]);
  let note = '';
  let pruning = false;
  let pruneNote = null; // { text, bad }
  const prune = () => {
    pruning = post({ t: 'pruneCaptures' });
    pruneNote = pruning ? null : { text: 'Not connected to the ScreenSquire hub.', bad: true };
    me.draw();
  };
  const finishPrune = (next) => {
    pruning = false;
    pruneNote = next;
    me.draw();
    refocus(body.querySelector('[data-id="prune"]'));
  };
  const diagnosticsRows = () => {
    const d = state.diagnostics;
    if (!d) return [h('p', { textContent: ws?.readyState === 1 ? 'Loading…' : 'Not connected to the ScreenSquire hub.' })];
    const c = d.captures;
    const stored = c.unsafePath ? '.screensquire/captures is not a real directory.'
      : c.unreadable ? 'Could not read .screensquire/captures.'
        : `${plural(c.count, 'capture')} (${formatBytes(c.bytes)})`;
    const installed = d.agents.filter((a) => a.installed);
    return [
      row(stored, h('button', { type: 'button', className: 'btn', 'data-id': 'prune', disabled: pruning, textContent: 'Prune now', title: 'Remove captures beyond the limits', onclick: prune })),
      h('p', { role: 'status', textContent: pruning ? 'Pruning…' : (pruneNote?.text ?? ''), style: pruneNote?.bad ? 'color:var(--bad)' : '', hidden: !pruning && !pruneNote }),
      row('Agents', h('span', { textContent: `${installed.length}/${d.agents.length} installed` })),
      ...(installed.length ? [h('p', { textContent: installed.map((a) => a.label).join(', ') })] : []),
      ...(d.mcp ? [row('MCP server', h('span', { textContent: d.mcp.enabled ? `${plural(d.mcp.effectiveToolsCount, 'tool')} · ${plural(d.mcp.connectedPages, 'page')}` : 'Off' }))] : []),
      row('Hub', h('span', { textContent: `v${d.version} · Node ${d.node}` })),
    ];
  };
  const body = h('div', { className: 'settings' });
  const el = h('div', { className: 'sheet' }, h('header', {}, 'Settings', button('close', 'Close', () => me.close())), body);
  const { helpTip, closeTips } = createHelpTips(el);
  let customToolsOpen = false;
  const row = (name, control) => h('div', { className: 'set' }, h('span', { textContent: name }), control);
  const enterPick = (name, id, other) => {
    const options = ENTER_KEYS.map((value) => ({ value, name: keyLabels(value, MAC).join(' + ') }));
    // Choosing the key the other one has swaps them.
    return row(name, pick(name, options, prefs[id], (v) => savePrefs({ [id]: v, ...(v === prefs[other] && { [other]: prefs[id] }) })));
  };
  const listen = (id) => {
    note = '';
    listening = (combo) => {
      if (combo === 'Escape') listening = null;
      else if (combo === 'Backspace' || combo === 'Delete') {
        listening = null;
        return savePrefs({ keys: { ...prefs.keys, [id]: '' } });
      } else {
        const taken = Object.keys(ACTIONS).find((k) => k !== id && prefs.keys[k] === combo);
        if (taken) note = `That is already used for “${ACTIONS[taken]}”.`;
        else if (!isUsable(combo) || /(^|\+)(Enter|NumpadEnter)$/.test(combo)) note = `Add ${MAC ? '⌃, ⌥ or ⌘' : 'Ctrl or Alt'}, so the shortcut does not get in the way of typing.`;
        else {
          listening = null;
          note = '';
          return savePrefs({ keys: { ...prefs.keys, [id]: combo } });
        }
      }
      me.draw();
    };
    listening.id = id;
    me.draw();
  };
  const me = {
    close: () => {
      listening = settings = null;
      el.remove();
    },
    pruned: ({ result, error }) => finishPrune(error ? { text: error, bad: true } : { text: describePrune(result) }),
    lost: () => pruning && finishPrune({ text: 'Connection lost. Try again when reconnected.', bad: true }),
    // Runs on every step of a resize, so it must not redraw the sheet.
    updateSize: (effective, mode, panelPrefs) => {
      sizeText.textContent = formatSize(effective, mode);
      resetSizeBtn.disabled = isDefaultSize(panelPrefs);
    },
    draw: () => {
      const focused = shadow.activeElement?.getAttribute('aria-label');
      const keyRow = (id) => {
        const on = listening?.id === id;
        const combo = prefs.keys[id];
        return row(ACTIONS[id], h('button', {
          type: 'button', className: on ? 'key listen' : 'key', 'aria-label': `${ACTIONS[id]}: ${on ? 'press the new keys' : combo ? keyLabels(combo, MAC).join(' ') : 'off'}`, 'data-id': id,
          onclick: () => (on ? ((listening = null), me.draw()) : listen(id)),
        }, on ? 'Press keys…' : combo ? kbd(combo) : 'Off'));
      };
      const active = shadow.activeElement?.dataset.id;
      const modelSetting = state.settings.find((s) => s.id === 'model');
      const modelOptions = [{ value: '', name: 'Agent default' }, ...(modelSetting?.options ?? [])];
      const savedCleanup = state.agent ? (prefs.cleanupModels?.[state.agent] ?? '') : '';
      const effectiveCleanup = modelOptions.some((o) => o.value === savedCleanup) ? savedCleanup : '';
      const cleanupSelect = pick('Dictation cleanup model', modelOptions, effectiveCleanup, (v) => {
        if (!state.agent) return;
        const nextModels = { ...(prefs.cleanupModels ?? {}) };
        if (v) nextModels[state.agent] = v;
        else delete nextModels[state.agent];
        savePrefs({ cleanupModels: nextModels });
      }, !state.agent || !modelSetting?.options?.length);
      const speechLabel = state.dictation?.url ? state.dictation.url : 'Not configured';
      const micOptions = [{ value: '', name: 'System default' }, ...micDevices.map((d) => ({ value: d.id, name: d.label }))];
      if (selectedMicId && !micOptions.some((o) => o.value === selectedMicId)) {
        micOptions.push({ value: selectedMicId, name: 'Saved microphone (unavailable)' });
      }
      const micSelect = pick('Microphone', micOptions, selectedMicId, (v) => setSelectedMic(v));
      const canDetectMics = !micPermGranted && window.isSecureContext && Boolean(navigator.mediaDevices?.getUserMedia);
      me.updateSize(effectiveDimensions(prefs.panel, viewport(main)), prefs.panel.mode, prefs.panel);
      const panelRows = companion || host.ownerDocument !== document ? [] : [
        row('Panel layout', h('div', { className: 'seg', role: 'group', 'aria-label': 'Panel layout' }, ...Object.entries(PANEL_MODES).map(([mode, name]) =>
          h('button', { type: 'button', textContent: name, 'aria-label': name, 'aria-pressed': String(prefs.panel.mode === mode), onclick: () => savePrefs({ panel: { ...prefs.panel, mode } }) })))),
        row('Panel size', h('div', { className: 'row', style: 'align-items:center' }, sizeText, resetSizeBtn)),
      ];
      body.replaceChildren(
        h('h3', { textContent: 'Appearance' }),
        row('Theme', h('div', { className: 'seg', role: 'group', 'aria-label': 'Theme' }, ...Object.entries(THEMES).map(([value, name]) =>
          h('button', { type: 'button', textContent: name, 'aria-label': `${name} theme`, 'aria-pressed': String(prefs.theme === value), onclick: () => savePrefs({ theme: value }) })))),
        ...panelRows,
        ...(companion ? [] : [h('label', { className: 'field-check' }, h('input', {
          type: 'checkbox', 'aria-label': 'Show runtime error badge', checked: prefs.errorBadge !== false, onchange: (e) => savePrefs({ errorBadge: e.target.checked }),
        }), 'Show runtime error badge')]),
        h('h3', { textContent: 'Message box' }),
        enterPick('Send', 'send', 'newline'),
        enterPick('New line', 'newline', 'send'),
        h('h3', { textContent: 'Dictation' }),
        row('Microphone', micSelect),
        ...(canDetectMics ? [row('Available devices', h('button', { type: 'button', className: 'btn', 'data-id': 'detect-mics', textContent: 'Detect microphones…', onclick: () => probeMicPermission() }))] : []),
        row('Speech server', h('button', { type: 'button', className: 'btn', title: speechLabel, textContent: state.dictation?.url ? 'Configure…' : 'Set up…', onclick: () => {
          me.close();
          openDictationSetup();
        } })),
        row('Cleanup model', cleanupSelect),
        ...(!modelSetting?.options?.length ? [h('p', { textContent: 'Cleanup model choices appear once the active agent reports its models.' })] : []),
        ...(() => {
          const mcp = mcpStateOrDefault();
          const user = mcp.user ?? DEFAULT_MCP;
          const effSet = new Set(mcp.effectiveTools ?? []);
          const restrictedTools = mcp.restrictedTools ?? {};
          const capLabel = (by) => (by === 'override' ? '(off by plugin options)' : '(off by project config)');
          const mcpHelp = helpTip('MCP server', [
            [h('strong', { textContent: 'Why set it up: ' }), 'Gives coding agents live access to this running, authenticated browser tab — DOM, React/Vue/Svelte source file:line, runtime errors, live screenshots, and optional interactions — without spinning up a separate headless browser.'],
            [h('strong', { textContent: 'Built-in chats: ' }), 'With Auto-attach enabled, ScreenSquire automatically attaches its live MCP server (', h('code', { textContent: 'screensquire-live' }), ') to new chat sessions.'],
            [h('strong', { textContent: 'External clients: ' }), 'Click ', h('strong', { textContent: 'Setup…' }), ' to copy Stdio or Streamable HTTP config for Claude Code, Antigravity, Cursor, or Codex. Your setting is stored in ', h('code', { textContent: '~/.config/screensquire/mcp.json' }), '; project config can only restrict access, never raise it.'],
          ]);
          const modeButtons = Object.entries(MCP_MODES).map(([mode, label]) =>
            h('button', {
              type: 'button',
              textContent: label,
              'aria-label': `MCP access: ${label}`,
              'aria-pressed': String(user.mode === mode),
              'data-id': `mcp-mode-${mode}`,
              onclick: () => {
                closeTips();
                post({ t: 'mcpConfig', config: { mode } });
              },
            }),
          );
          const summaryText = !mcp.enabled
            ? (mcp.restrictionSummary ? `0 tools enabled (${mcp.restrictionSummary}).` : 'MCP server is off — no tools are exposed.')
            : `${plural(effSet.size, 'tool')} enabled${mcp.restrictionSummary ? ` (${mcp.restrictionSummary})` : ''}.`;
          const renderToolGroup = (title, tier) => {
            const list = MCP_TOOLS.filter((t) => t.tier === tier);
            return [
              h('div', { className: 'mcp-tools-group', textContent: title }),
              ...list.map((tool) => {
                const isChecked = user.mode === 'custom'
                  ? Boolean(user.tools?.[tool.id])
                  : user.mode === 'full' || (user.mode === 'read-only' && tool.tier === 'read');
                const cappedBy = restrictedTools[tool.id];
                const cb = h('input', {
                  type: 'checkbox',
                  'data-id': `mcp-tool-${tool.id}`,
                  'aria-label': tool.label,
                  checked: isChecked,
                  onchange: (e) => {
                    const baseTools = user.mode === 'custom'
                      ? { ...(user.tools ?? {}) }
                      : Object.fromEntries(MCP_TOOLS.map((t) => [t.id, user.mode === 'full' || (user.mode === 'read-only' && t.tier === 'read')]));
                    baseTools[tool.id] = e.target.checked;
                    post({ t: 'mcpConfig', config: { mode: 'custom', tools: baseTools } });
                  },
                });
                return h('label', { className: 'mcp-tool-row' },
                  cb,
                  h('span', { className: 'mcp-tool-meta' },
                    h('span', {}, tool.label, cappedBy ? ' ' : null, cappedBy ? h('span', { className: 'mcp-tool-cap', textContent: capLabel(cappedBy) }) : null),
                    h('span', { className: 'mcp-tool-desc', textContent: tool.description }),
                  ),
                );
              }),
            ];
          };
          const toolsBox = h('div', { className: 'mcp-tools' },
            ...renderToolGroup('Read-only tools', 'read'),
            ...renderToolGroup('Interactive tools', 'write'),
          );
          const toolsSection = user.mode === 'off'
            ? null
            : user.mode === 'custom'
              ? toolsBox
              : h('details', {
                  className: 'mcp-details',
                  open: customToolsOpen,
                  ontoggle: (e) => { customToolsOpen = e.target.open; },
                }, h('summary', { textContent: 'Customize individual tools' }), toolsBox);
          const autoAttachCap = mcp.autoAttachRestrictedBy ? ` ${capLabel(mcp.autoAttachRestrictedBy)}` : '';
          return [
            h('div', { className: 'field-head' }, h('h3', { textContent: 'MCP server' }), mcpHelp),
            mcp.damaged ? h('div', { className: 'mcp-banner bad', role: 'alert', textContent: '~/.config/screensquire/mcp.json could not be read — MCP defaulted to Off until you choose a mode.' }) : null,
            mcp.restrictionSummary ? h('div', { className: 'mcp-banner', 'data-mcp-restriction': '', textContent: mcp.restrictionSummary }) : null,
            row('Access', h('div', { className: 'seg', role: 'group', 'aria-label': 'MCP access level' }, ...modeButtons)),
            h('p', { 'data-mcp-summary': '', textContent: summaryText }),
            toolsSection,
            h('label', { className: 'field-check' },
              h('input', {
                type: 'checkbox',
                'data-id': 'mcp-auto-attach',
                'aria-label': 'Auto-attach to ScreenSquire chats',
                checked: Boolean(user.autoAttach),
                onchange: (e) => post({ t: 'mcpConfig', config: { autoAttach: e.target.checked } }),
              }),
              'Auto-attach to ScreenSquire chats',
              autoAttachCap ? h('span', { className: 'mcp-tool-cap', textContent: autoAttachCap }) : null,
            ),
            h('p', { textContent: 'Restrictions take effect immediately; newly enabled tools appear in new chat sessions.' }),
            row('External clients', h('button', {
              type: 'button',
              className: 'btn',
              'data-id': 'mcp-setup',
              textContent: 'Setup…',
              onclick: () => {
                me.close();
                openMcpSetup();
              },
            })),
          ].filter(Boolean);
        })(),
        h('h3', { textContent: 'Shortcuts' }),
        ...Object.keys(ACTIONS).filter((id) => !companion || (id !== 'chat' && id !== 'pick')).map(keyRow),
        h('p', { role: 'status', textContent: note || (listening ? 'Backspace turns it off. Esc cancels.' : 'Select a shortcut to change it.') }),
        h('div', { style: 'margin-top:8px' }, h('button', { type: 'button', className: 'btn', textContent: 'Reset to defaults', onclick: () => {
          listening = null;
          note = '';
          savePrefs(DEFAULT_PREFS);
        } })),
        h('h3', { textContent: 'Diagnostics' }),
        ...diagnosticsRows(),
      );
      const again = active ? `[data-id="${active}"]` : focused ? `[aria-label="${CSS.escape(focused)}"]` : null;
      if (again) body.querySelector(again)?.focus();
    },
  };
  settings = me;
  chatBox.append(el);
  post({ t: 'diagnostics' });
  refreshMicDevices().then(() => settings === me && me.draw());
  me.draw();
  body.querySelector('button').focus();
}

// ---------- capturing ----------
let capturing = false;
let activeMcpCapture = null;
let userCaptureWaiting = 0;
const mcpCaptureQueue = [];

function pumpMcpCaptureQueue() {
  if (activeMcpCapture || userCaptureWaiting > 0 || !mcpCaptureQueue.length) return;
  while (mcpCaptureQueue.length) {
    const job = mcpCaptureQueue.shift();
    if (job.isCancelled?.() || (job.expiresAt != null && job.getHubNow() >= job.expiresAt)) {
      job.reject(new Error('MCP screenshot expired or was cancelled before capturing.'));
      continue;
    }
    activeMcpCapture = (async () => {
      try {
        job.resolve(await job.run());
      } catch (err) {
        job.reject(err);
      } finally {
        activeMcpCapture = null;
        pumpMcpCaptureQueue();
      }
    })();
    return;
  }
}

function enqueueMcpCapture(run, { expiresAt = null, getHubNow: hubNow = getHubNow, isCancelled = () => false } = {}) {
  return new Promise((resolve, reject) => {
    mcpCaptureQueue.push({ run, resolve, reject, expiresAt, getHubNow: hubNow, isCancelled });
    pumpMcpCaptureQueue();
  });
}

async function withUserCaptureSlot(run) {
  userCaptureWaiting++;
  try {
    if (activeMcpCapture) await activeMcpCapture.catch(() => {});
    return await run();
  } finally {
    userCaptureWaiting--;
    pumpMcpCaptureQueue();
  }
}

// Resolves with whether `run` went through without an error.
async function attempt(run) {
  if (capturing) {
    flash('A capture is already in progress.');
    return false;
  }
  capturing = true;
  try {
    await run();
    return true;
  } catch (err) {
    flash(err?.message || String(err));
    return false;
  } finally {
    capturing = false;
  }
}

const hide = () => {
  if (companion) return () => {};
  host.style.visibility = 'hidden';
  return () => (host.style.visibility = '');
};

// In a page, declining to share falls back to drawing the page. The companion has no page to draw.
let declined = false;
async function prepare() {
  if (isSharing()) return;
  if (canShareScreen() && !declined) {
    try {
      return void (await share({ companion }));
    } catch (err) {
      if (companion) throw new Error('Nothing was shared, so there is nothing to capture.');
      if (err?.name === 'NotAllowedError') declined = true;
      else console.warn('ScreenSquire: screen sharing failed', err);
    }
  }
  if (companion) throw new Error('This browser cannot share the screen. Use Chrome on a computer.');
}

const contextFor = async (extra) => (companion ? { capturedAt: new Date().toISOString(), source: 'Shared window or screen' } : collect(extra));
// The data of a capture, and what a later redaction needs to find its place in it. send() leaves the latter out.
async function dataFor(extra, matchesPage) {
  const focused = companion ? null : focusedBox(); // now, as collect() also reads the focus first
  return { context: await contextFor(extra), matchesPage: matchesPage && !companion, focusedBox: focused };
}

async function shoot() {
  await prepare();
  const { canvas, matchesPage } = await withUserCaptureSlot(() => grab({ hide }));
  addDraft({ kind: 'screenshot', name: 'Screen', images: [toImage(canvas)], thumb: toThumb(canvas), ...(await dataFor({}, matchesPage)) });
}

// `groups` are copies of what the list showed, so they do not change while the screenshot is taken.
// `prompt` words the request for the groups that fit; `onError` takes a failure instead of the message above the composer.
async function attachTriage(groups, { prompt = buildTriagePrompt, onError = null } = {}) {
  if (!groups.length) return;
  if (state.drafts.length >= MAX_DRAFTS) {
    flash(DRAFTS_FULL); // before a screenshot is taken for nothing
    return;
  }
  const total = groups.length;
  const sent = groups.slice(0, MAX_ATTACH_GROUPS);
  const attach = async () => {
    await prepare();
    const { canvas, matchesPage } = await withUserCaptureSlot(() => grab({ hide }));
    const data = await dataFor({}, matchesPage);
    data.context.triageProblems = buildTriageContextEntry(sent);
    const added = addDraft({
      kind: 'error triage',
      name: sent.length > 1 ? `${sent.length} errors` : sent[0].kind === 'network' ? 'Failed req' : 'Error',
      images: [toImage(canvas)],
      thumb: toThumb(canvas),
      ...data,
      // A card counts from the start of its turn, the list from the start of the session.
      triageRefs: sent.map(({ signature, lastId, count, totalCount, globalTotalCount }) => ({ signature, lastId, count, totalCount: globalTotalCount ?? totalCount })),
    });
    if (!added) return;
    if (!input.value.trim()) input.value = prompt(sent); // fixed wording: nothing from the page may pose as the user
    updateSendBtn();
    if (total > sent.length) flash(`${sent.length} of ${total} problems attached — ${total - sent.length} remaining.`);
    input.focus();
  };
  return attempt(onError ? () => attach().catch((err) => onError(err?.message || String(err))) : attach);
}

async function shootRegion() {
  await prepare();
  const { canvas, matchesPage } = await withUserCaptureSlot(() => grab({ hide }));
  const area = await inOverlay(() => selectArea(canvas));
  if (!area) return;
  const part = crop(canvas, area);
  const k = innerWidth / canvas.width;
  const region = matchesPage ? Object.fromEntries(Object.entries(area).map(([n, v]) => [n, Math.round(v * k)])) : null;
  const verifyRegionContainers = region ? regionContainersAt(region) : undefined;
  addDraft({ kind: 'screenshot of a selected region', name: 'Region', images: [toImage(part)], thumb: toThumb(part), ...(await dataFor({ region }, matchesPage)), verifyRegionContainers });
}

const GONE = 'The selected element is no longer on the page.';
const PICK_MARGIN = 16; // page shown around a picked element
// Where an element is now, and the part of the viewport to capture for it. Null once it has left the page.
function measureTarget(el) {
  if (!el.isConnected) return null;
  const r = el.getBoundingClientRect();
  const [vw, vh] = [innerWidth, innerHeight];
  const clamp = (v, max) => Math.min(Math.max(v, 0), max);
  const [x, y] = [clamp(r.left - PICK_MARGIN, vw), clamp(r.top - PICK_MARGIN, vh)];
  const rect = { x, y, width: clamp(r.right + PICK_MARGIN, vw) - x, height: clamp(r.bottom + PICK_MARGIN, vh) - y };
  return { rawBox: [r.x, r.y, r.width, r.height].map(Math.round), rect, vw, vh };
}
const targetProblem = (m) =>
  !m ? GONE : m.rect.width < 2 || m.rect.height < 2 ? 'The selected element is off-screen or too small to capture.' : null;

// Captures the page once and says where each element was in that very picture: { shot, final } or { error } for each.
async function captureVisibleTargets(els) {
  let pageOnly = false; // once true it stays true: a shared monitor never lines up with the page
  const tryGrab = async () => {
    let before = els.map(measureTarget);
    const nothing = () => before.every((m) => targetProblem(m));
    const problems = () => before.map((m) => ({ error: targetProblem(m) }));
    if (nothing()) return problems();
    let shot = await withUserCaptureSlot(() => grab({ hide, pageOnly }));
    if (!shot.matchesPage) {
      pageOnly = true;
      before = els.map(measureTarget);
      if (nothing()) return problems();
      shot = await withUserCaptureSlot(() => grab({ hide, pageOnly }));
    }
    return els.map((el, i) => {
      const was = before[i];
      const error = targetProblem(was);
      if (error) return { error };
      const final = measureTarget(el);
      if (!final) return { error: GONE };
      const stable = final.vw === was.vw && final.vh === was.vh && Object.keys(final.rect).every((k) => Math.abs(final.rect[k] - was.rect[k]) <= 2);
      return { shot, final, stable };
    });
  };
  const shifted = (list) => list.some((g) => !g.error && !g.stable);
  let got = await tryGrab();
  if (shifted(got)) got = await tryGrab();
  if (shifted(got) && !pageOnly) {
    pageOnly = true;
    got = await tryGrab();
  }
  return got.map((g) => (g.error || !g.stable ? { error: g.error ?? 'The page layout shifted while capturing that element. Try picking it again.' } : g));
}
const captureTarget = async (el) => (await captureVisibleTargets([el]))[0];

async function elementDraft(el, { shot, final }, { note = '', pinIndex = 0, pinTotal = 1 } = {}) {
  const [kx, ky] = [shot.canvas.width / final.vw, shot.canvas.height / final.vh];
  const { x, y, width, height } = final.rect;
  const part = crop(shot.canvas, { x: x * kx, y: y * ky, width: width * kx, height: height * ky });
  const name = componentName(el) ?? el.tagName.toLowerCase();
  const data = await dataFor({ element: el, region: final.rect, box: final.rawBox }, true);
  if (note.trim()) data.context.pickedElement.note = note.trim().slice(0, 500);
  return {
    kind: 'picked element',
    name: pinTotal > 1 ? `#${pinIndex + 1} ${name}`.slice(0, 20) : name.slice(0, 18),
    images: [toImage(part)],
    thumb: toThumb(part),
    verifyTarget: makeVerifyTarget(el),
    ...data,
  };
}

// Scrolls to an element, captures it and puts everything back: { draft } or { error }. `force` is for one that a pane hides
// although its place is inside the window.
async function captureScrolledTo(el, { savedBox = null, force = false, pin } = {}) {
  const plan = planElementScroll(el.getBoundingClientRect(), { vw: innerWidth, vh: innerHeight, savedBox });
  if (force && plan.mode === 'none') plan.mode = 'center';
  const scrollSnap = plan.mode === 'none' ? null : snapshotScrollPositions(el);
  try {
    if (plan.mode === 'center') el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    else if (plan.mode === 'offset') scrollByOffset(el, plan.deltaX, plan.deltaY);
    if (scrollSnap) await new Promise((r) => requestAnimationFrame(r));
    const got = await captureTarget(el);
    return got.error ? got : { draft: await elementDraft(el, got, pin) };
  } finally {
    if (scrollSnap) restoreScrollPositions(scrollSnap);
  }
}

// Returns { draft } or { error } for each pin, in the same order.
async function capturePins(pins) {
  const results = [];
  const failed = (err) => ({ error: err?.message || String(err) });
  const metaOf = (i) => ({ note: pins[i].note, pinIndex: i, pinTotal: pins.length });
  const visible = [];
  const offscreen = [];
  pins.forEach(({ element: el }, i) => {
    if (!el.isConnected) {
      results[i] = { error: GONE };
      return;
    }
    const { width, height } = el.getBoundingClientRect();
    if (targetProblem(measureTarget(el)) === null && isOnScreen(el)) visible.push(i);
    else if (width >= 2 && height >= 2) offscreen.push(i);
    else results[i] = { error: 'The selected element is off-screen or too small to capture.' };
  });
  if (visible.length) {
    const shots = await captureVisibleTargets(visible.map((i) => pins[i].element)).catch((err) => visible.map(() => failed(err)));
    for (const [k, i] of visible.entries()) {
      results[i] = shots[k].error ? shots[k] : await elementDraft(pins[i].element, shots[k], metaOf(i)).then((draft) => ({ draft }), failed);
    }
  }
  for (const i of offscreen) results[i] = await captureScrolledTo(pins[i].element, { force: true, pin: metaOf(i) }).catch(failed);
  return results;
}

async function shootElement() {
  if (companion) return;
  if (host.ownerDocument !== document) return flash('Element picker requires the in-page widget. Close the floating window to pick an element.');
  if (document.querySelector('dialog:modal')) return flash('A native modal dialog is open and sits above the element picker. Close the dialog to pick page elements, or use Region instead.');
  const remaining = MAX_DRAFTS - state.drafts.length;
  if (remaining <= 0) return flash(DRAFTS_FULL);
  await prepare(); // first, because the browser's sharing bar changes the size of the page
  const wasOpen = !main.hidden;
  main.hidden = fab.hidden = true;
  let pins = null;
  let results = [];
  try {
    pins = await inOverlay(() => pickElement({ root, maxPicks: remaining }));
    if (pins) results = await capturePins(pins);
  } finally {
    main.hidden = !wasOpen;
    fab.hidden = wasOpen;
    if (wasOpen && !results.some((r) => r.draft)) input.focus();
  }
  if (!pins) return;
  const lost = []; // { note, number, error }
  pins.forEach(({ note }, i) => {
    const { draft, error } = results[i];
    // An attachment from elsewhere may have taken the place in the meantime.
    if (!draft || !addDraft(draft)) lost.push({ note: note.trim(), number: i + 1, error: error ?? DRAFTS_FULL });
  });
  if (!lost.length) return;
  const notes = lost.filter((p) => p.note).map((p) => `Note for uncaptured element #${p.number}: ${p.note}`);
  if (notes.length) {
    input.value = [input.value, ...notes].filter(Boolean).join('\n');
    updateSendBtn();
    if (main.hidden) setOpen(true);
  }
  if (pins.length === 1) return flash(`${lost[0].error}${notes.length ? ' Its note was kept in the message box.' : ''}`);
  const kept = !notes.length ? '.' : notes.length > 1 ? '; their notes were kept in the message box.' : '; its note was kept in the message box.';
  flash(`${lost.length} of ${pins.length} picked elements could not be captured${kept}`);
}

// ---------- checking a turn's result ----------
// Never sent or saved: send() picks the fields that leave the page.
const makeVerifyTarget = (el) => ({ elementRef: new WeakRef(el), ...verifyElementPath(el) });
function regionContainersAt(rect) {
  const el = deepElementAt(rect.x + rect.width / 2, rect.y + rect.height / 2);
  return el ? scrollableAncestors(el).map((node) => ({ ref: new WeakRef(node), left: node.scrollLeft, top: node.scrollTop })) : [];
}

// Changes the bar in place. The card itself is never rebuilt for it, so clicks, selections and open editors survive.
function syncVerifyCard(itemId) {
  const wrap = log.querySelector(`.changes[data-item-id="${CSS.escape(itemId)}"] > .verify-wrap`);
  const v = verifyStore.get(`${state.chat}:${itemId}`);
  if (wrap && v) updateVerifyBar(wrap, v, { off: state.busy || ws?.readyState !== 1 });
}
const focusVerifyButton = (itemId, action) =>
  log.querySelector(`.changes[data-item-id="${CSS.escape(itemId)}"] button[data-verify-action="${CSS.escape(action)}"]:not(:disabled)`)?.focus({ preventScroll: true });

function clearPendingTurn() {
  pendingTurn?.unsub?.();
  pendingTurn = null;
}
function stopActiveWatch({ finalize = true, interrupted = false } = {}) {
  activeWatch?.({ finalize, interrupted });
  activeWatch = null;
}

// Counts from here on what goes wrong in the page. `attached` holds the signatures of the problems in the message.
// `interrupted`: the hub started this turn by itself, perhaps before the page had settled after the last one.
function trackTurn(target, attached, { interrupted = false } = {}) {
  clearPendingTurn();
  stopActiveWatch({ interrupted }); // a card that was still settling gets its result now
  const turn = {
    chatId: state.chat,
    startIndex: state.items.length,
    sawBusy: false,
    claimed: false,
    target,
    baselineSignatures: seenSignatures.snapshot(),
    attachedSignatures: attached,
    newStore: createProblemStore({ maxGroups: 25 }),
    knownStore: createProblemStore({ maxGroups: 25 }),
    globalTotals: new Map(),
    onIngest: null,
    unsub: null,
  };
  // Runs after the listener that feeds `triage`, so its totals include this problem.
  turn.unsub = onProblem((problem, meta) => {
    const sig = problemSignature(problem);
    if (!(turn.baselineSignatures.has(sig) ? turn.knownStore : turn.newStore).ingest(problem, meta)) return;
    const total = triage.totalCountFor(sig);
    if (total != null) turn.globalTotals.set(sig, total);
    turn.onIngest?.();
  });
  pendingTurn = turn;
}

// Ties the pending turn to its card and watches the page until the next message.
function claimTurnChanges(item) {
  const turn = pendingTurn;
  pendingTurn = null;
  turn.claimed = true;
  const cardArrivedProblemId = latestProblemId();
  const entry = {
    chatId: turn.chatId, itemId: item.id, status: 'settling', newProblems: [], recurringAttached: [], stillOccurringKnown: [], allBeforeCard: false,
    target: turn.target, busy: false, error: null, cleanup: null,
  };
  const stampGroups = (list, origin) => list.map((g) => ({ ...g, origin, globalTotalCount: turn.globalTotals.get(g.signature) ?? g.totalCount }));
  const syncEntry = (withoutErrors = 'clean') => {
    const fresh = stampGroups(turn.newStore.list(), 'new');
    const known = turn.knownStore.list().filter((g) => g.lastId > cardArrivedProblemId); // those that stopped before are fixed
    const recurring = stampGroups(known.filter((g) => turn.attachedSignatures.has(g.signature)), 'recurring');
    Object.assign(entry, {
      newProblems: fresh,
      recurringAttached: recurring,
      stillOccurringKnown: known.filter((g) => !turn.attachedSignatures.has(g.signature)),
      allBeforeCard: fresh.length > 0 && fresh.every((g) => g.lastId <= cardArrivedProblemId),
      status: fresh.length || recurring.length ? 'errors' : withoutErrors,
    });
    syncVerifyCard(entry.itemId);
  };
  let throttleTimer = null;
  let settleTimer = setTimeout(() => {
    settleTimer = null;
    syncEntry();
    turn.onIngest = () => {
      throttleTimer ??= setTimeout(() => {
        throttleTimer = null;
        syncEntry();
      }, VERIFY_THROTTLE_MS);
    };
  }, VERIFY_SETTLE_MS);
  const stopWatch = ({ finalize = false, interrupted = false } = {}) => {
    const late = throttleTimer !== null; // counted, but not shown yet
    clearTimeout(settleTimer);
    clearTimeout(throttleTimer);
    settleTimer = throttleTimer = null;
    turn.onIngest = null;
    turn.unsub?.();
    if (activeWatch === stopWatch) activeWatch = null;
    if (finalize && (late || entry.status === 'settling')) syncEntry(interrupted && entry.status === 'settling' ? 'unchecked' : 'clean');
  };
  entry.cleanup = stopWatch;
  activeWatch = stopWatch;
  verifyStore.set(`${turn.chatId}:${item.id}`, entry);
}

// Captures the target of an earlier message again: { draft, note } or { error }.
async function shootTarget(target) {
  const inPage = host.ownerDocument === document;
  if (target.kind === 'picked element') {
    if (!inPage) return { error: 'Recapturing a picked element requires the in-page widget. Close the floating window first.' };
    return shootElementAgain(target);
  }
  if (target.kind === 'screenshot of a selected region') {
    if (!inPage) return { error: 'Recapturing a page region requires the in-page widget. Close the floating window first.' };
    return shootRegionAgain(target);
  }
  await prepare();
  const { canvas, matchesPage } = await grab({ hide });
  return { draft: { kind: 'screenshot', name: 'Screen', images: [toImage(canvas)], thumb: toThumb(canvas), ...(await dataFor({}, matchesPage)) }, note: null };
}

async function shootElementAgain(target) {
  const gone = { error: 'The original element is no longer on this page. Use Pick or Screen to capture a new target.' };
  const alive = target.elementRef?.deref();
  let el = alive?.isConnected ? alive : null;
  if (!el) {
    const found = resolveElementPath(target.selectorSteps, { doc: document, expectedTag: target.tag });
    if (found.reason === 'ambiguous') return { error: 'Multiple elements match the original target after the page updated. Use Pick to select it again.' };
    if (!found.el) return gone;
    el = found.el;
    target.elementRef = new WeakRef(el);
  }
  await prepare(); // before scrolling, because the browser's sharing bar changes the size of the page
  if (!el.isConnected) return gone;
  const rawRect = el.getBoundingClientRect();
  if (rawRect.width < 2 || rawRect.height < 2) return { error: 'The original element is hidden or too small to capture.' };
  const { draft, error } = await captureScrolledTo(el, { savedBox: target.savedBox });
  if (error) return { error: error.includes('off-screen') ? 'The original element is off-screen or hidden. Scroll it into view and try again.' : error };
  const note = wasBoxClipped(target.savedBox, target.savedViewport) ? 'The element was only partly visible in the Before capture' : null;
  return { draft, note };
}

async function shootRegionAgain(target) {
  const outside = { error: 'The saved region is outside the current viewport. Scroll back to it or capture a new region.' };
  const measureRegion = () => {
    const nodes = (target.containers ?? []).map((c) => ({ ...c, node: c.ref.deref() }));
    const live = nodes.filter(({ node }) => node?.isConnected);
    const containerDeltas = live.map(({ node, left, top }) => ({ dx: left - node.scrollLeft, dy: top - node.scrollTop }));
    const rect = translateAndClampRegion(target, { scrollX: Math.round(scrollX), scrollY: Math.round(scrollY), vw: innerWidth, vh: innerHeight, containerDeltas });
    return { rect, containerMissing: live.length < nodes.length };
  };
  await prepare();
  if (!measureRegion().rect) return outside;
  let shot = await grab({ hide });
  if (!shot.matchesPage) shot = await grab({ hide, pageOnly: true });
  const { rect, containerMissing } = measureRegion();
  if (!rect) return outside;
  const [kx, ky] = [shot.canvas.width / innerWidth, shot.canvas.height / innerHeight];
  const part = crop(shot.canvas, { x: rect.x * kx, y: rect.y * ky, width: rect.width * kx, height: rect.height * ky });
  const { viewportWidth: vw, viewportHeight: vh } = target;
  const notes = [
    vw != null && vh != null && (vw !== innerWidth || vh !== innerHeight) ? `Viewport changed since capture (${vw}×${vh} → ${innerWidth}×${innerHeight})` : null,
    containerMissing ? 'Scrollable container changed since capture' : null,
  ].filter(Boolean);
  const verifyRegionContainers = regionContainersAt(rect);
  const draft = {
    kind: 'screenshot of a selected region', name: 'Region', images: [toImage(part)], thumb: toThumb(part), ...(await dataFor({ region: rect }, true)), verifyRegionContainers,
  };
  return { draft, note: notes.join(' · ') || null };
}

// Runs a card's action. `run` returns whether the focus should go back to the card's button, which loses it while disabled.
async function runCardAction(item, v, action, run) {
  let restoreFocus = false;
  v.busy = true;
  v.error = null;
  syncVerifyCard(item.id);
  try {
    restoreFocus = await run();
  } catch (err) {
    v.error = err?.message || String(err);
    restoreFocus = true;
  } finally {
    v.busy = false;
    syncVerifyCard(item.id);
    if (restoreFocus) focusVerifyButton(item.id, action);
  }
}
// Only marks the card as busy inside attempt(): that refuses to run while another capture is going on.
async function compareTarget(item, v) {
  if (v.busy || !v.target?.beforeImage) return;
  const { beforeImage, name, redactions } = v.target; // it may be dropped for newer cards in the meantime
  await attempt(() => runCardAction(item, v, 'compare', async () => {
    const { error, draft, note } = await shootTarget(v.target);
    if (error) throw new Error(error);
    if (host.ownerDocument === document && document.querySelector('dialog:modal')) {
      v.error = 'A native modal dialog opened over the page. Close the dialog, then compare again.';
      return false; // the page cannot take the focus now
    }
    const strokes = redactions?.length ? await mapRedactions(draft.images[0], redactions) : null;
    const afterImage = strokes ? await applyRedactionsToImage(draft.images[0], strokes, { captureScale: captureScaleOf(draft) }) : draft.images[0];
    const notes = [note, strokes && 'Mapped redactions from Before (positions may have shifted — review in Annotate before attaching)'];
    const choice = await inOverlay(() => openCompare({ root, beforeImage, afterImage, label: name, note: notes.filter(Boolean).join(' · ') || null }));
    if (choice !== 'attach') return true;
    return !(strokes ? await reviewRedactions(draft, strokes) : addDraft(draft));
  }));
}
async function recaptureTarget(item, v) {
  if (v.busy || !v.target) return;
  if (state.drafts.length >= MAX_DRAFTS) return flash(DRAFTS_FULL);
  await attempt(() => runCardAction(item, v, 'recapture', async () => {
    const { error, draft } = await shootTarget(v.target);
    if (error) throw new Error(error);
    if (!v.target.redactions?.length) return !addDraft(draft);
    return !(await reviewRedactions(draft, await mapRedactions(draft.images[0], v.target.redactions)));
  }));
}
async function attachVerifyErrors(item, v) {
  const groups = [...v.newProblems, ...v.recurringAttached];
  if (v.busy || !groups.length) return;
  if (state.drafts.length >= MAX_DRAFTS) return flash(DRAFTS_FULL);
  await runCardAction(item, v, 'attach-errors', async () => {
    let failed = false;
    const ran = await attachTriage(groups, { prompt: buildVerifyErrorPrompt, onError: (text) => {
      v.error = text;
      failed = true;
    } });
    return failed || !ran;
  });
}

// Shows the frozen frame and resolves with a rectangle in its pixels, or null.
function selectArea(canvas) {
  return new Promise((resolve) => {
    const win = host.ownerDocument.defaultView;
    const k = Math.min(win.innerWidth / canvas.width, win.innerHeight / canvas.height);
    const w = canvas.width * k;
    const hgt = canvas.height * k;
    const left = (win.innerWidth - w) / 2;
    const top = (win.innerHeight - hgt) / 2;
    canvas.style.cssText = `left:${left}px;top:${top}px;width:${w}px;height:${hgt}px`;
    const box = h('div', { className: 'box', hidden: true });
    let from = null;
    let rect = null;
    const at = (e) => ({ x: Math.min(Math.max(e.clientX - left, 0), w), y: Math.min(Math.max(e.clientY - top, 0), hgt) });
    const finish = (value) => {
      layer.remove();
      resolve(value);
    };
    const layer = h('div', {
      className: 'pick',
      tabIndex: -1,
      onkeydown: (e) => e.key === 'Escape' && finish(null),
      onpointerdown: (e) => {
        from = at(e);
        layer.setPointerCapture(e.pointerId);
      },
      onpointermove: (e) => {
        if (!from) return;
        const p = at(e);
        rect = { x: Math.min(p.x, from.x), y: Math.min(p.y, from.y), width: Math.abs(p.x - from.x), height: Math.abs(p.y - from.y) };
        box.hidden = false;
        box.style.cssText = `left:${left + rect.x}px;top:${top + rect.y}px;width:${rect.width}px;height:${rect.height}px`;
      },
      onpointerup: () => {
        if (!rect || rect.width < 5 || rect.height < 5) {
          from = rect = null;
          box.hidden = true;
          return;
        }
        finish({ x: rect.x / k, y: rect.y / k, width: rect.width / k, height: rect.height / k });
      },
    }, canvas, box, h('p', {}, 'Drag over the part to attach. ', h('button', {
      type: 'button', className: 'btn', textContent: 'Cancel', onpointerdown: (e) => e.stopPropagation(), onclick: () => finish(null),
    })));
    root.append(layer);
    layer.focus();
  });
}

async function toggleClip() {
  if (clip) return clip.stop();
  await prepare();
  const wasOpen = !main.hidden;
  const done = () => {
    clip = null;
    rec.hidden = true;
    clipBtn.classList.remove('on');
    clipBtn.lastChild.data = 'Clip';
    if (!companion) setOpen(wasOpen);
  };
  clip = record({
    onEnd: async ({ since, ...shot }) => {
      done();
      addDraft({ kind: 'clip', name: `Clip, ${shot.images.length} frames`, ...shot, context: await contextFor({ since }) });
    },
  });
  if (companion) {
    clipBtn.classList.add('on');
    clipBtn.lastChild.data = 'Stop';
  } else {
    main.hidden = true;
    fab.hidden = true;
    rec.hidden = false;
  }
}

async function pasteImages(e) {
  const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/'));
  if (!files.length) return;
  e.preventDefault();
  for (const file of files) {
    const bitmap = await createImageBitmap(file);
    const whole = document.createElement('canvas');
    whole.width = bitmap.width;
    whole.height = bitmap.height;
    whole.getContext('2d').drawImage(bitmap, 0, 0);
    addDraft({ kind: 'pasted image', name: 'Pasted', images: [toImage(whole)], thumb: toThumb(whole), context: await contextFor() });
  }
}

// Only what the hub needs: never the image or the data from before a redaction.
const capturesOf = (drafts) => drafts.map(({ kind, images, video, context, thumb }) => ({ kind, images, video, context, thumb }));

// ---------- follow-ups ----------
// What was written during a turn waits in the hub. Until the hub says it has a message, a copy is kept here.
const queueOf = ({ queue = [], queuePaused = false, queuePauseReason = null, queuePauseDetail = null }) => ({ queue, queuePaused, queuePauseReason, queuePauseDetail });
function queueFollowUp() {
  const text = input.value.trim();
  if (!text && !state.drafts.length) return;
  if (state.queue.length + pendingEnqueues.size >= MAX_QUEUE) return flash(`Queue is full (up to ${MAX_QUEUE} follow-up messages).`);
  const id = makeUuid();
  const drafts = [...state.drafts];
  const target = companion ? null : pickPrimaryTarget(drafts);
  const triageRefs = drafts.flatMap((d) => d.triageRefs ?? []);
  pendingEnqueues.set(id, { id, text, drafts, target, triageRefs, timer: null, socket: ws });
  queuedVerifyMeta.set(id, { target, triageRefs });
  if (!post({ t: 'queue', id, text, captures: capturesOf(drafts) })) {
    pendingEnqueues.delete(id);
    queuedVerifyMeta.delete(id);
    return flash('Not connected to the hub.');
  }
  clearLastInsertion();
  input.value = '';
  state.drafts = [];
  renderChips();
}
function acceptFollowUp(id) {
  const p = pendingEnqueues.get(id);
  if (!p) return;
  clearTimeout(p.timer);
  pendingEnqueues.delete(id);
  triage.markSent(p.triageRefs);
}
// Back into the message box, before what has been written since.
function restoreFollowUps(list, why) {
  const lost = list.filter((p) => pendingEnqueues.delete(p.id));
  if (!lost.length) return;
  for (const p of lost) {
    clearTimeout(p.timer);
    queuedVerifyMeta.delete(p.id);
  }
  input.value = [...lost.map((p) => p.text), input.value].filter((t) => t.trim()).join('\n\n');
  const drafts = [...lost.flatMap((p) => p.drafts), ...state.drafts];
  state.drafts = drafts.slice(0, MAX_DRAFTS);
  renderChips();
  flash(why);
  if (drafts.length > MAX_DRAFTS) flash(DRAFTS_FULL);
}
// Back in a chat: what was sent over the lost connection has either arrived or not. What went over this one gets an answer of its own.
function reconcileFollowUps({ queue = [], items }, switched) {
  if (switched) queuedVerifyMeta.clear();
  const waiting = new Set(queue.map((q) => q.id));
  const missing = [];
  for (const p of [...pendingEnqueues.values()].filter((x) => x.socket !== ws)) {
    if (!switched && (waiting.has(p.id) || items.some((x) => x.type === 'user' && x.queueId === p.id))) acceptFollowUp(p.id);
    else missing.push(p);
  }
  restoreFollowUps(missing, 'Your follow-up had not reached the hub. It is back in the message box.');
  for (const id of queuedVerifyMeta.keys()) if (!waiting.has(id) && !pendingEnqueues.has(id)) queuedVerifyMeta.delete(id);
}

let editingQueued = null; // { id, text }
const PAUSED = { stopped: 'stopped', error: 'error', git: 'git action' };
function renderQueue() {
  const { queue } = state;
  queueBar.hidden = !queue.length;
  if (editingQueued && !queue.some((q) => q.id === editingQueued.id)) editingQueued = null;
  const off = ws?.readyState !== 1;
  const active = queueBar.contains(shadow.activeElement) ? shadow.activeElement : null;
  const at = active && { key: active.dataset.key, selection: active.dataset.key?.startsWith('field') ? [active.selectionStart, active.selectionEnd] : null };
  const btn = (key, text, label, onclick, className = 'btn') => h('button', { type: 'button', className, textContent: text, title: label, 'aria-label': label, disabled: off, 'data-key': key, onclick });

  const row = (q) => {
    if (editingQueued?.id === q.id) {
      const stop = () => {
        editingQueued = null;
        renderQueue();
      };
      const save = () => {
        if (post({ t: 'queueEdit', id: q.id, text: editingQueued.text.trim() })) stop();
        else flash('Not connected to the hub.');
      };
      const multiline = q.text.includes('\n'); // an input would drop the line breaks
      return h('div', { className: 'queue-item' },
        h(multiline ? 'textarea' : 'input', {
          ...(!multiline && { type: 'text' }), value: editingQueued.text, 'aria-label': 'Edit queued message', 'data-key': `field:${q.id}`,
          oninput: (e) => (editingQueued.text = e.target.value),
          onkeydown: (e) => {
            if (e.isComposing) return;
            if (e.key === 'Escape') stop();
            else if (e.key === 'Enter' && !multiline) save();
          },
        }),
        btn(`save:${q.id}`, 'Save', 'Save', save, 'btn main'), btn(`cancel:${q.id}`, 'Cancel', 'Cancel edit', stop));
    }
    const text = q.text.trim() || '(Attachment only)';
    const more = q.captureCount - 1;
    return h('div', { className: 'queue-item' },
      q.thumbs[0] ? h('span', { className: 'queue-thumb' }, h('img', { src: q.thumbs[0], alt: '' }), more > 0 ? h('small', { textContent: `+${more}` }) : null) : null,
      h('span', { className: 'queue-text', textContent: text, title: text }),
      btn(`edit:${q.id}`, 'Edit', 'Edit queued message', () => {
        editingQueued = { id: q.id, text: q.text };
        renderQueue();
        queueBar.querySelector('[data-key^="field"]')?.focus();
      }),
      state.busy ? null : btn(`now:${q.id}`, 'Send now', 'Send now', () => post({ t: 'queueSendNow', id: q.id })),
      h('button', { type: 'button', className: 'ic', title: 'Remove queued message', 'aria-label': 'Remove queued message', disabled: off, 'data-key': `remove:${q.id}`, onclick: () => post({ t: 'queueRemove', id: q.id }) }, icon('close')));
  };
  queueBar.replaceChildren(
    h('div', { className: 'queue-head' },
      h('strong', { textContent: `Queued (${queue.length})` }),
      !state.busy && state.queuePaused ? h('span', { className: 'queue-paused', textContent: `Paused (${PAUSED[state.queuePauseReason] ?? state.queuePauseDetail ?? 'waiting'})` }) : null,
      ...(state.busy ? [] : [btn('resume', 'Resume', 'Resume', () => post({ t: 'queueResume' }), 'btn main'), btn('clear', 'Clear', 'Clear queue', () => post({ t: 'queueClear' }))])),
    ...queue.map(row));
  if (!at) return;
  const same = at.key && queueBar.querySelector(`[data-key="${CSS.escape(at.key)}"]:not(:disabled)`);
  if (!same) return input.focus({ preventScroll: true });
  same.focus({ preventScroll: true });
  if (at.selection) same.setSelectionRange(...at.selection);
}

function send() {
  const text = input.value.trim();
  if (state.busy || (!text && !state.drafts.length)) return;
  const captures = capturesOf(state.drafts);
  const triageRefs = state.drafts.flatMap((d) => d.triageRefs ?? []);
  if (!post({ t: 'prompt', text, captures })) return flash('Not connected to the hub.');
  if (!companion) trackTurn(pickPrimaryTarget(state.drafts), new Set(triageRefs.map((r) => r.signature)));
  triage.markSent(triageRefs);
  clearLastInsertion();
  input.value = '';
  state.drafts = [];
  state.busy = true;
  renderChips();
  renderBar();
  log.scrollTop = log.scrollHeight;
}

// ---------- dictation ----------
let dictationSheet = null;
function openDictationSetup() {
  dictationSheet?.close();
  const d = state.dictation ?? { url: null, model: 'whisper-large-v3', language: 'en', cleanup: true, hasKey: false, locked: {} };
  const locked = d.locked ?? {};
  const lockNote = (src) => (src === 'project' ? 'Managed by project config' : src === 'env' ? 'Managed by environment' : src === 'override' ? 'Managed by plugin' : null);
  const currentOrigin = (() => {
    try {
      return d.url ? new URL(d.url).origin : null;
    } catch {
      return null;
    }
  })();

  const urlIn = h('input', { type: 'url', value: d.url ?? '', placeholder: 'http://127.0.0.1:8000/v1', disabled: Boolean(locked.url) });
  const modelIn = h('input', { type: 'text', value: d.model ?? 'whisper-large-v3', placeholder: 'whisper-large-v3', disabled: Boolean(locked.model) });
  const keyIn = h('input', { type: 'password', value: '', autocomplete: 'off', placeholder: d.hasKey ? 'Saved for this server (leave blank to keep)' : 'Optional API key', disabled: Boolean(locked.apiKey) });
  const clearKey = h('input', { type: 'checkbox', disabled: Boolean(locked.apiKey) });
  const langIn = h('input', { type: 'text', value: d.language ?? 'en', placeholder: 'en (blank = auto-detect)', disabled: Boolean(locked.language) });
  const cleanIn = h('input', { type: 'checkbox', checked: d.cleanup !== false, disabled: Boolean(locked.cleanup) });
  const errEl = h('p', { className: 'error', role: 'alert', hidden: true });
  const saveBtn = h('button', { type: 'submit', className: 'btn main', textContent: 'Save' });
  const statusEl = h('p', { className: 'dict-status', role: 'status', hidden: true });
  const testBtn = h('button', { type: 'button', className: 'btn', textContent: 'Test connection', onclick: () => testConnection() });

  // The typed URL and what is wrong with it, if anything.
  const readUrl = () => {
    const url = urlIn.value.trim();
    if (!url) return { error: 'Enter a speech server URL (http:// or https://).' };
    try {
      if (!['http:', 'https:'].includes(new URL(url).protocol)) throw new Error();
    } catch {
      return { error: 'Speech server URL must start with http:// or https://.' };
    }
    return { url };
  };

  let testAbort = null;
  let testSeq = 0;
  const showTest = (text, color) => {
    statusEl.textContent = text;
    statusEl.style.color = `var(${color})`;
    statusEl.hidden = false;
  };
  // An answer for values that are no longer in the form must not be shown.
  const invalidateTest = () => {
    testSeq++;
    testAbort?.abort();
    testAbort = null;
    statusEl.hidden = true;
    statusEl.textContent = '';
    testBtn.disabled = false;
  };
  const testConnection = async () => {
    invalidateTest();
    const seq = ++testSeq;
    const draft = {};
    if (!locked.url) {
      const { url, error } = readUrl();
      if (error) return showTest(error, '--bad');
      draft.url = url;
    }
    if (!token) return showTest('Not connected to the ScreenSquire hub.', '--bad');
    if (!locked.model) draft.model = modelIn.value.trim() || 'whisper-large-v3';
    if (!locked.apiKey) {
      if (clearKey.checked) draft.clearApiKey = true;
      else if (keyIn.value.trim()) draft.apiKey = keyIn.value.trim();
    }
    const ac = (testAbort = new AbortController());
    testBtn.disabled = true;
    showTest('Testing…', '--dim');
    let text;
    let color = '--bad';
    try {
      const res = await fetch(new URL('api/dictate/test', BASE), {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(draft),
        signal: ac.signal,
      });
      const data = await res.json();
      text = data.message ?? data.error ?? 'The connection test failed.';
      if (data.ok) color = data.reachableOnly || data.keyWithheld || data.modelFound === false ? '--dim' : '--add';
    } catch {
      text = 'Could not reach the ScreenSquire hub.';
    }
    if (seq !== testSeq) return;
    testAbort = null;
    testBtn.disabled = false;
    refocus(testBtn);
    showTest(text, color);
  };

  const form = h('form', {
    className: 'sheet',
    onsubmit: (e) => {
      e.preventDefault();
      errEl.hidden = true;
      if (ws?.readyState !== 1) return me.fail('Not connected to the ScreenSquire hub.');
      const cfg = {};
      if (!locked.url) {
        const { url, error } = readUrl();
        if (error) return me.fail(error);
        cfg.url = url;
      }
      if (!locked.model) cfg.model = modelIn.value.trim() || 'whisper-large-v3';
      if (!locked.language) cfg.language = langIn.value.trim();
      if (!locked.cleanup) cfg.cleanup = cleanIn.checked;
      if (!locked.apiKey) {
        if (clearKey.checked) cfg.clearApiKey = true;
        else if (keyIn.value.trim()) cfg.apiKey = keyIn.value.trim();
      }
      saveBtn.disabled = true;
      post({ t: 'dictationConfig', config: cfg });
    },
  });
  const { helpTip } = createHelpTips(form);

  const field = (label, el, lock, hint, tip) => h('div', { className: 'field' },
    h('div', { className: 'field-head' }, h('label', { textContent: label }), tip ?? null),
    el,
    lock ? h('small', { textContent: lockNote(lock) }) : hint ? h('small', { textContent: hint }) : null);

  const urlHelp = helpTip('Speech server URL', [
    [h('strong', { textContent: 'Local (free & private): ' }), 'Run an OpenAI-compatible Whisper server locally, then enter ', h('code', { textContent: 'http://127.0.0.1:8000/v1' }), '.'],
    [h('strong', { textContent: 'Speaches (Docker): ' }), h('code', { textContent: 'docker run -p 8000:8000 ghcr.io/speaches-ai/speaches:latest-cpu' }), ' (use ', h('code', { textContent: 'latest-cuda' }), ' + ', h('code', { textContent: '--gpus=all' }), ' for GPU; e.g. model ', h('code', { textContent: 'Systran/faster-whisper-small' }), ').'],
    [h('strong', { textContent: 'whisper.cpp: ' }), h('code', { textContent: 'whisper-server -m model.bin --port 8000 --inference-path /v1/audio/transcriptions --convert' }), '.'],
    [h('strong', { textContent: 'Hosted: ' }), 'e.g. ', h('code', { textContent: 'https://api.openai.com/v1' }), ' or ', h('code', { textContent: 'https://api.groq.com/openai/v1' }), '. Audio is posted to ', h('code', { textContent: '<url>/audio/transcriptions' }), '.'],
  ]);

  const keyHelp = helpTip('API key', [
    [h('strong', { textContent: 'Local servers: ' }), 'Leave this blank — Speaches and ', h('code', { textContent: 'whisper.cpp' }), ' do not require an API key.'],
    [h('strong', { textContent: 'Hosted providers: ' }), 'Paste your OpenAI or Groq key (sent as ', h('code', { textContent: 'Authorization: Bearer …' }), ').'],
    [h('strong', { textContent: 'Storage: ' }), 'Saved per server origin in ', h('code', { textContent: '~/.config/screensquire/dictation.json' }), ' (mode ', h('code', { textContent: '0600' }), '), never returned to the browser, and stripped from spawned agents. Or set ', h('code', { textContent: 'SCREENSQUIRE_STT_API_KEY' }), ' in ', h('code', { textContent: '.env.local' }), '.'],
  ]);

  urlIn.oninput = () => {
    let nextOrig = null;
    try {
      nextOrig = urlIn.value.trim() ? new URL(urlIn.value.trim()).origin : null;
    } catch {
      nextOrig = null;
    }
    keyIn.placeholder = d.hasKey && nextOrig === currentOrigin ? 'Saved for this server (leave blank to keep)' : 'Optional API key';
  };
  for (const el of [urlIn, modelIn, keyIn]) el.addEventListener('input', invalidateTest);
  clearKey.addEventListener('change', invalidateTest);

  form.append(
    h('header', {}, 'Speech server setup', button('close', 'Close', () => me.close())),
    field('Speech server URL (OpenAI-compatible /v1)', urlIn, locked.url, 'Example: http://127.0.0.1:8000/v1 or https://api.openai.com/v1', urlHelp),
    field('STT model', modelIn, locked.model),
    field('API key (optional)', keyIn, locked.apiKey, 'Stored per server origin in ~/.config/screensquire/dictation.json', keyHelp),
    ...(d.hasKey && !locked.apiKey ? [h('label', { className: 'field-check' }, clearKey, 'Clear saved key for this server')] : []),
    field('Language', langIn, locked.language, 'Leave blank to auto-detect'),
    h('label', { className: 'field-check' }, cleanIn, 'Clean up transcripts with active agent'),
    ...(locked.cleanup ? [h('small', { textContent: lockNote(locked.cleanup), style: 'color:var(--dim);font-size:11.5px' })] : []),
    errEl,
    statusEl,
    h('div', { className: 'row', style: 'margin-top:auto' }, saveBtn, testBtn, h('button', { type: 'button', className: 'btn', textContent: 'Cancel', onclick: () => me.close() })),
  );

  const me = {
    close: () => {
      invalidateTest();
      dictationSheet = null;
      form.remove();
    },
    saved: () => {
      me.close();
      micBtn.focus();
    },
    fail: (msg) => {
      saveBtn.disabled = false;
      errEl.textContent = msg;
      errEl.hidden = false;
    },
    lost: () => saveBtn.disabled && me.fail('The connection was lost. Try again when reconnected.'),
  };
  dictationSheet = me;
  chatBox.append(form);
  (locked.url ? modelIn : urlIn).focus();
}

function openMcpSetup() {
  micMenu?.close();
  dictationSheet?.close();
  mcpSheet?.close();

  let transport = 'stdio';
  let testing = false;
  let testResult = null;
  let testAbort = null;
  let testSeq = 0;

  const sheetEl = h('div', { className: 'sheet' });
  const { helpTip, closeTips } = createHelpTips(sheetEl);
  const body = h('div', { className: 'mcp-sheet-body' });
  const testBtn = h('button', { type: 'button', className: 'btn main', 'data-id': 'mcp-test', textContent: 'Test MCP server', onclick: () => runTest() });
  const backBtn = h('button', {
    type: 'button',
    className: 'btn',
    textContent: 'Back to Settings',
    onclick: () => {
      me.close();
      openSettings();
    },
  });

  const makeCopySnippet = (label, codeText, btnLabel) => {
    const pre = h('pre', { textContent: codeText });
    const msg = h('span', { className: 'preview-copy-msg', role: 'status' });
    let timer;
    const btn = h('button', {
      type: 'button',
      className: 'btn',
      textContent: btnLabel,
      onclick: async () => {
        msg.textContent = (await copyText(codeText, pre)) ? 'Copied' : 'Press Ctrl/Cmd+C';
        clearTimeout(timer);
        timer = setTimeout(() => { msg.textContent = ''; }, 1800);
      },
    });
    return h('div', { className: 'mcp-snippet' },
      h('div', { className: 'mcp-snippet-head' }, h('span', { textContent: label }), h('span', { className: 'mcp-snippet-actions' }, msg, btn)),
      pre,
    );
  };

  const runTest = async () => {
    if (!token) {
      testResult = { ok: false, message: 'Not connected to the ScreenSquire hub.' };
      me.draw();
      return;
    }
    testAbort?.abort();
    const seq = ++testSeq;
    const ac = (testAbort = new AbortController());
    testing = true;
    testResult = null;
    me.draw();
    try {
      const res = await fetch(new URL('api/mcp/test', BASE), {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ ...(pageId && { pageId }) }),
        signal: ac.signal,
      });
      const data = await res.json().catch(() => null);
      if (seq !== testSeq) return;
      testResult = data ?? { ok: false, message: `Test failed (HTTP ${res.status}).` };
    } catch {
      if (seq !== testSeq) return;
      testResult = { ok: false, message: 'Could not reach the ScreenSquire hub.' };
    } finally {
      if (seq === testSeq) {
        testing = false;
        testAbort = null;
        me.draw();
        refocus(testBtn);
      }
    }
  };

  const renderTestStatus = () => {
    if (testing) return h('p', { className: 'dict-status', role: 'status', textContent: 'Testing MCP server…', style: 'color:var(--dim)' });
    if (!testResult) return null;
    const steps = testResult.steps;
    const stepLine = (name, s) => {
      if (!s) return null;
      const cls = s.ok ? 'mcp-step-ok' : 'mcp-step-bad';
      const detail = s.detail ? ` — ${s.detail}` : '';
      return h('div', { className: cls, textContent: `${s.ok ? '✓' : '✕'} ${name}${detail}` });
    };
    return h('div', { 'data-mcp-test-result': '' },
      h('p', {
        className: 'dict-status',
        role: 'status',
        textContent: testResult.message || (testResult.ok ? 'MCP server test passed.' : 'MCP server test failed.'),
        style: `color:var(${testResult.ok ? '--add' : '--bad'})`,
      }),
      steps ? h('div', { className: 'mcp-steps' },
        stepLine('Endpoint', steps.endpoint),
        stepLine('Tools', steps.tools),
        stepLine('Live page', steps.page),
      ) : null,
    );
  };

  const setupHelp = helpTip('Client configuration', [
    [h('strong', { textContent: 'Stdio (recommended): ' }), 'Runs ', h('code', { textContent: 'screensquire mcp' }), ' locally and reads your token from ', h('code', { textContent: '~/.config/screensquire/token' }), ', so no secrets ever go into ', h('code', { textContent: '.mcp.json' }), '. Use server name ', h('code', { textContent: 'screensquire' }), ' (built-in auto-attach uses ', h('code', { textContent: 'screensquire-live' }), ' to avoid collisions).'],
    [h('strong', { textContent: 'Streamable HTTP: ' }), 'Connect directly to the endpoint URL with ', h('code', { textContent: 'Authorization: Bearer <token>' }), ' (run ', h('code', { textContent: 'screensquire token' }), ' to print it).'],
    [h('strong', { textContent: 'Self-signed HTTPS: ' }), 'Set ', h('code', { textContent: 'NODE_EXTRA_CA_CERTS=/path/to/ca.pem' }), ' in the environment before starting ScreenSquire and your MCP client/agent.'],
    [h('strong', { textContent: 'Panel-closed presence: ' }), 'When MCP is enabled, open app tabs stay reachable to external MCP clients even while the chat panel is closed.'],
  ]);

  const me = {
    close: () => {
      testAbort?.abort();
      mcpSheet = null;
      sheetEl.remove();
    },
    lost: () => {
      if (testing) {
        testing = false;
        testResult = { ok: false, message: 'Connection lost. Try again when reconnected.' };
        me.draw();
      }
    },
    draw: () => {
      const mcp = mcpStateOrDefault();
      const endpoint = mcp.endpoint ?? new URL('mcp', BASE).href;
      let remoteEndpoint = false;
      try {
        const hostName = new URL(endpoint).hostname.toLowerCase();
        remoteEndpoint = hostName !== '127.0.0.1' && hostName !== 'localhost' && !hostName.endsWith('.localhost') && hostName !== '[::1]';
      } catch {
        remoteEndpoint = false;
      }
      const stdioArgs = ['-y', 'screensquire', 'mcp', '--url', endpoint, ...(remoteEndpoint ? ['--allow-remote'] : [])];
      const stdioJson = JSON.stringify(
        {
          mcpServers: {
            screensquire: {
              command: 'npx',
              args: stdioArgs,
            },
          },
        },
        null,
        2,
      );
      const claudeCmd = `claude mcp add screensquire -- npx ${stdioArgs.join(' ')}`;
      const httpJson = JSON.stringify(
        {
          mcpServers: {
            screensquire: {
              type: 'http',
              url: endpoint,
              headers: {
                Authorization: 'Bearer <run: screensquire token>',
              },
            },
          },
        },
        null,
        2,
      );

      testBtn.disabled = testing;
      body.replaceChildren(
        h('div', { className: 'mcp-status-row' },
          h('span', { className: `mcp-badge ${mcp.enabled ? 'on' : 'off'}`, textContent: mcp.enabled ? 'Enabled' : 'Disabled' }),
          h('span', { textContent: `${plural((mcp.effectiveTools ?? []).length, 'tool')} · ${plural(mcp.connectedPages ?? 0, 'live page')}` }),
        ),
        h('small', { style: 'color:var(--dim);overflow-wrap:anywhere', textContent: `Endpoint: ${endpoint}` }),
        h('div', { className: 'field-head' }, h('strong', { style: 'font-size:13px', textContent: 'Client configuration' }), setupHelp),
        h('div', { className: 'seg', role: 'group', 'aria-label': 'MCP transport' },
          h('button', {
            type: 'button',
            textContent: 'Stdio (recommended)',
            'aria-pressed': String(transport === 'stdio'),
            onclick: () => {
              closeTips();
              transport = 'stdio';
              me.draw();
            },
          }),
          h('button', {
            type: 'button',
            textContent: 'HTTP (Streamable)',
            'aria-pressed': String(transport === 'http'),
            onclick: () => {
              closeTips();
              transport = 'http';
              me.draw();
            },
          }),
        ),
        ...(transport === 'stdio'
          ? [
              ...(remoteEndpoint ? [h('small', { style: 'color:var(--dim)', textContent: 'Non-loopback hub address detected — --allow-remote is included for the stdio bridge.' })] : []),
              makeCopySnippet('.mcp.json (no secrets stored)', stdioJson, 'Copy JSON'),
              makeCopySnippet('Claude Code CLI', claudeCmd, 'Copy command'),
            ]
          : [
              makeCopySnippet('Streamable HTTP endpoint', endpoint, 'Copy URL'),
              makeCopySnippet('HTTP client config (run `screensquire token` for Bearer value)', httpJson, 'Copy JSON'),
            ]),
        renderTestStatus(),
      );
    },
  };

  sheetEl.append(
    h('header', {}, 'MCP server setup', button('close', 'Close', () => me.close())),
    body,
    h('div', { className: 'row', style: 'margin-top:auto' }, testBtn, backBtn),
  );
  mcpSheet = me;
  chatBox.append(sheetEl);
  me.draw();
  testBtn.focus();
}

let selectedMicId = load(localStorage, 'micId') ?? '';
let micDevices = []; // [{ id, label }]
let micPermGranted = false;
let micMenu = null;

function setSelectedMic(id) {
  selectedMicId = id || '';
  keep(localStorage, 'micId', selectedMicId || null);
  settings?.draw();
}

async function refreshMicDevices() {
  if (!navigator.mediaDevices?.enumerateDevices) {
    micDevices = [];
    micPermGranted = false;
    return { supported: false, granted: false, devices: [] };
  }
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    const inputs = all.filter((d) => d.kind === 'audioinput');
    const granted = inputs.some((d) => Boolean(d.label));
    const seen = new Set();
    const devices = [];
    for (const d of inputs) {
      if (!d.deviceId || d.deviceId === 'default' || seen.has(d.deviceId)) continue;
      seen.add(d.deviceId);
      devices.push({ id: d.deviceId, label: d.label || `Microphone ${devices.length + 1}` });
    }
    micDevices = devices;
    micPermGranted = granted;
    return { supported: true, granted, devices };
  } catch {
    return { supported: true, granted: false, devices: micDevices };
  }
}

async function probeMicPermission() {
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    flash('Microphone access requires HTTPS or localhost.');
    return false;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
    await refreshMicDevices();
    settings?.draw();
    return true;
  } catch (err) {
    const name = err?.name;
    if (name === 'NotAllowedError' || name === 'SecurityError') {
      flash('Microphone access was denied or blocked by browser or page Permissions-Policy.');
    } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      flash('No microphone was found on this device.');
    } else {
      flash(err?.message || 'Could not access the microphone.');
    }
    return false;
  }
}

navigator.mediaDevices?.addEventListener?.('devicechange', () => {
  refreshMicDevices().then(() => {
    settings?.draw();
    micMenu?.draw();
  });
});

function openMicMenu() {
  if (micMenu) return micMenu.close();
  const el = h('div', {
    className: 'mic-menu',
    role: 'menu',
    'aria-label': 'Choose microphone',
    onkeydown: (e) => {
      const items = [...el.querySelectorAll('button')];
      const idx = items.indexOf(shadow.activeElement);
      if (e.key === 'Escape') {
        e.preventDefault();
        me.close();
        micBtn.focus();
      } else if (e.key === 'Tab') {
        me.close();
      } else if (e.key === 'ArrowDown' && items.length) {
        e.preventDefault();
        items[(idx + 1 + items.length) % items.length].focus();
      } else if (e.key === 'ArrowUp' && items.length) {
        e.preventDefault();
        items[(idx - 1 + items.length) % items.length].focus();
      } else if (e.key === 'Home' && items.length) {
        e.preventDefault();
        items[0].focus();
      } else if (e.key === 'End' && items.length) {
        e.preventDefault();
        items[items.length - 1].focus();
      }
    },
  });
  const onDocDown = (e) => {
    const path = e.composedPath?.() ?? [];
    if (!path.includes(el) && !path.includes(micBtn)) me.close();
  };
  const owner = host.ownerDocument;
  owner.addEventListener('pointerdown', onDocDown, true);
  const draw = () => {
    const options = [{ id: '', label: 'System default' }, ...micDevices];
    if (selectedMicId && !options.some((o) => o.id === selectedMicId)) {
      options.push({ id: selectedMicId, label: 'Saved microphone (unavailable)' });
    }
    const rows = options.map((opt) => {
      const chosen = opt.id === selectedMicId;
      return h('button', {
        type: 'button',
        role: 'menuitemradio',
        'aria-checked': String(chosen),
        onclick: () => {
          setSelectedMic(opt.id);
          me.close();
          micBtn.focus();
        },
      },
      h('span', { className: 'mm-chk', 'aria-hidden': 'true' }, chosen ? icon('check') : null),
      h('span', { className: 'mm-lbl', textContent: opt.label, title: opt.label }));
    });
    const extra = [];
    if (!micPermGranted && window.isSecureContext && navigator.mediaDevices?.getUserMedia) {
      extra.push(
        h('div', { className: 'mic-menu-sep', role: 'separator' }),
        h('button', {
          type: 'button',
          role: 'menuitem',
          className: 'mm-act',
          onclick: async () => {
            const ok = await probeMicPermission();
            if (ok && micMenu === me) {
              draw();
              el.querySelector('button')?.focus();
            }
          },
        }, h('span', { className: 'mm-lbl', textContent: 'Allow access to list mics…' })),
      );
    }
    el.replaceChildren(h('div', { className: 'mic-menu-head', textContent: 'Microphone' }), ...rows, ...extra);
  };
  const me = {
    draw,
    close: () => {
      owner.removeEventListener('pointerdown', onDocDown, true);
      el.remove();
      if (micMenu === me) micMenu = null;
    },
  };
  micMenu = me;
  draw();
  chatBox.append(el);
  el.querySelector('[aria-checked="true"]')?.focus() ?? el.querySelector('button')?.focus();
  refreshMicDevices().then(() => {
    if (micMenu !== me) return;
    const focused = el.contains(shadow.activeElement);
    draw();
    if (focused) (el.querySelector('[aria-checked="true"]') ?? el.querySelector('button'))?.focus();
  });
}

let dictState = 'idle'; // 'idle' | 'requesting' | 'recording' | 'transcribing' | 'cleaning'
let dictationSeq = 0;
let dictStream = null;
let dictRecorder = null;
let dictChunks = [];
let dictTimer = 0;
let dictTick = 0;
let dictStartAt = 0;
let dictAbort = null;
let dictRaw = '';
let dictOriginChat = null;
let lastInsertion = null;
let dictAudioCtx = null;
let dictMeterRaf = 0;
let dictMeterEl = null;
let dictMeterBars = null;
let dictStatusEl = null;
let dictTimeEl = null;
let dictHeardVoice = false;

function formatDuration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function stopAudioMeter() {
  if (dictMeterRaf) {
    cancelAnimationFrame(dictMeterRaf);
    dictMeterRaf = 0;
  }
  if (dictAudioCtx) {
    try {
      dictAudioCtx.close().catch(() => {});
    } catch {
      // ignore
    }
    dictAudioCtx = null;
  }
  dictMeterEl = null;
  dictMeterBars = null;
  dictStatusEl = null;
  dictTimeEl = null;
  dictHeardVoice = false;
}

function startAudioMeter(stream) {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx || !dictMeterBars) return;
  let ctx;
  try {
    ctx = new AudioCtx();
    const src = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.65;
    src.connect(analyser);
    dictAudioCtx = ctx;
    const timeData = new Uint8Array(analyser.fftSize);
    const freqData = new Uint8Array(analyser.frequencyBinCount);
    const bands = [[2, 5], [5, 9], [9, 15], [15, 24], [24, 36]];
    const step = () => {
      if (dictAudioCtx !== ctx || dictState !== 'recording' || !dictMeterBars) return;
      analyser.getByteTimeDomainData(timeData);
      analyser.getByteFrequencyData(freqData);
      let sum = 0;
      for (let i = 0; i < timeData.length; i++) {
        const v = (timeData[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / timeData.length);
      const active = rms > 0.018;
      if (active && !dictHeardVoice) {
        dictHeardVoice = true;
        if (dictStatusEl) dictStatusEl.textContent = 'Listening…';
      }
      dictMeterEl?.classList.toggle('active', active);
      const weights = [0.65, 0.88, 1, 0.86, 0.62];
      for (let i = 0; i < bands.length; i++) {
        const [lo, hi] = bands[i];
        let bandSum = 0;
        for (let b = lo; b < hi; b++) bandSum += freqData[b];
        const bandNorm = bandSum / ((hi - lo) * 255);
        const energy = Math.min(1, Math.max(rms * 2.4 * weights[i], bandNorm * 1.35));
        dictMeterBars[i].style.height = `${Math.round(3 + energy * 13)}px`;
      }
      dictMeterRaf = requestAnimationFrame(step);
    };
    dictMeterRaf = requestAnimationFrame(step);
  } catch {
    if (ctx) ctx.close().catch(() => {});
  }
}

function clearLastInsertion() {
  lastInsertion = null;
  origBar.hidden = true;
  origBar.replaceChildren();
}

function checkLastInsertion() {
  if (!lastInsertion) return;
  if (input.value.slice(lastInsertion.start, lastInsertion.end) !== lastInsertion.inserted) {
    clearLastInsertion();
  }
}

function insertTextAtRange(text, start, end) {
  input.focus();
  input.setSelectionRange(start, end);
  if (!input.ownerDocument.execCommand('insertText', false, text)) {
    input.setRangeText(text, start, end, 'end');
  }
  updateSendBtn();
}

function showUseOriginalPill(info) {
  lastInsertion = info;
  origBar.hidden = false;
  origBar.replaceChildren(
    h('span', { className: 'dict-label', textContent: 'Transcript cleaned up.' }),
    h('button', {
      type: 'button',
      className: 'btn',
      textContent: 'Use original',
      onclick: () => {
        if (!lastInsertion || state.chat !== lastInsertion.chatId) return clearLastInsertion();
        if (input.value.slice(lastInsertion.start, lastInsertion.end) !== lastInsertion.inserted) return clearLastInsertion();
        const { start, end, raw } = lastInsertion;
        clearLastInsertion();
        insertTextAtRange(raw, start, end);
      },
    }),
    button('close', 'Dismiss', clearLastInsertion),
  );
}

function updateDictClock() {
  if (dictState !== 'recording' || !dictTimeEl) return;
  const elapsed = Date.now() - dictStartAt;
  dictTimeEl.textContent = formatDuration(elapsed);
  if (dictStatusEl && dictAudioCtx && !dictHeardVoice && elapsed >= 3000) {
    dictStatusEl.textContent = 'No audio detected…';
  }
}

function renderDictBar() {
  const recOn = dictState === 'recording';
  const wasOn = micBtn.classList.contains('on');
  micBtn.classList.toggle('on', recOn);
  micBtn.setAttribute('aria-pressed', String(recOn));
  micBtn.setAttribute('aria-label', recOn ? 'Stop dictation' : 'Dictate with your voice');
  if (wasOn !== recOn) micBtn.replaceChildren(icon(recOn ? 'stop' : 'mic'));
  if (dictState === 'idle') {
    dictBar.hidden = true;
    dictBar.replaceChildren();
    dictMeterEl = dictMeterBars = dictStatusEl = dictTimeEl = null;
    return;
  }
  dictBar.hidden = false;
  if (recOn) {
    if (dictTimeEl?.isConnected) return updateDictClock();
    const bars = Array.from({ length: 5 }, () => h('i'));
    dictMeterBars = bars;
    dictMeterEl = h('span', { className: 'mic-meter', 'aria-hidden': 'true' }, ...bars);
    dictStatusEl = h('span', { textContent: 'Listening…' });
    dictTimeEl = h('span', { className: 'dict-time', textContent: formatDuration(Date.now() - dictStartAt) });
    dictBar.setAttribute('role', 'status');
    dictBar.replaceChildren(
      dictMeterEl,
      h('span', { className: 'dict-label' }, dictStatusEl, dictTimeEl),
      h('button', { type: 'button', className: 'btn', textContent: 'Cancel', onclick: cancelDictation }),
    );
    return;
  }
  dictMeterEl = dictMeterBars = dictStatusEl = dictTimeEl = null;
  const label = dictState === 'requesting'
    ? 'Waiting for microphone…'
    : dictState === 'transcribing'
      ? 'Transcribing…'
      : 'Cleaning up…';
  const rawBtn = dictState === 'cleaning'
    ? h('button', {
        type: 'button',
        className: 'btn',
        textContent: 'Use raw text',
        onclick: () => {
          const seq = dictationSeq;
          const raw = dictRaw;
          const originChatId = dictOriginChat;
          const ac = dictAbort;
          finishDictation(seq, raw, { raw, cleaned: false, originChatId });
          ac?.abort();
        },
      })
    : null;
  dictBar.replaceChildren(
    h('span', { className: 'dict-label', textContent: label }),
    ...(rawBtn ? [rawBtn] : []),
    h('button', { type: 'button', className: 'btn', textContent: 'Cancel', onclick: cancelDictation }),
  );
}

function stopDictMedia() {
  clearTimeout(dictTimer);
  clearInterval(dictTick);
  dictTimer = dictTick = 0;
  stopAudioMeter();
  if (dictRecorder) {
    dictRecorder.ondataavailable = null;
    dictRecorder.onstop = null;
    dictRecorder.onerror = null;
    if (dictRecorder.state !== 'inactive') {
      try {
        dictRecorder.stop();
      } catch {
        // ignore
      }
    }
    dictRecorder = null;
  }
  if (dictStream) {
    dictStream.getTracks().forEach((t) => t.stop());
    dictStream = null;
  }
}

function cancelDictation() {
  dictationSeq++;
  const ac = dictAbort;
  dictAbort = null;
  dictRaw = '';
  dictOriginChat = null;
  dictChunks = [];
  stopDictMedia();
  ac?.abort();
  dictState = 'idle';
  renderDictBar();
}

function finishDictation(seq, text, { raw = text, cleaned = false, notice = null, originChatId = state.chat } = {}) {
  if (seq !== dictationSeq) return;
  dictationSeq++;
  dictAbort = null;
  dictRaw = '';
  dictOriginChat = null;
  dictChunks = [];
  stopDictMedia();
  dictState = 'idle';
  renderDictBar();
  if (state.chat !== originChatId) return;
  const trimmed = String(text ?? '').trim();
  const trimmedRaw = String(raw ?? '').trim();
  if (!trimmed) {
    if (notice) flash(notice);
    return;
  }
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? input.value.length;
  const needBefore = start > 0 && !/\s/.test(input.value[start - 1]);
  const needAfter = end < input.value.length && !/\s/.test(input.value[end]);
  const toInsert = `${needBefore ? ' ' : ''}${trimmed}${needAfter ? ' ' : ''}`;
  const rawToInsert = `${needBefore ? ' ' : ''}${trimmedRaw}${needAfter ? ' ' : ''}`;
  clearLastInsertion();
  insertTextAtRange(toInsert, start, end);
  if (notice) flash(notice);
  if (cleaned && trimmed !== trimmedRaw) {
    showUseOriginalPill({ start, end: start + toInsert.length, inserted: toInsert, raw: rawToInsert, chatId: originChatId });
  }
}

function pickAudioMime() {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') return '';
  for (const m of ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg']) {
    if (MediaRecorder.isTypeSupported(m)) return m;
  }
  return '';
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const str = String(reader.result ?? '');
      const comma = str.indexOf(',');
      resolve(comma >= 0 ? str.slice(comma + 1) : str);
    };
    reader.onerror = () => reject(new Error('Could not read recorded audio.'));
    reader.readAsDataURL(blob);
  });
}

async function toggleDictation({ fromShortcut = false } = {}) {
  if (fromShortcut && main.hidden) setOpen(true);
  if (dictState === 'recording') {
    if (dictRecorder && dictRecorder.state !== 'inactive') dictRecorder.stop();
    return;
  }
  if (dictState !== 'idle') return;
  if (ws?.readyState !== 1) return flash('Not connected to the ScreenSquire hub.');
  if (!state.dictation?.url) return openDictationSetup();

  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    return flash('Microphone access requires HTTPS or localhost.');
  }
  if (typeof MediaRecorder === 'undefined') {
    return flash('This browser does not support audio recording.');
  }

  const seq = ++dictationSeq;
  dictOriginChat = state.chat;
  dictState = 'requesting';
  clearLastInsertion();
  renderDictBar();

  let stream;
  let usedFallbackMic = false;
  try {
    const audioConstraint = selectedMicId ? { deviceId: { exact: selectedMicId } } : true;
    stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraint });
  } catch (err) {
    if (selectedMicId && (err?.name === 'OverconstrainedError' || err?.name === 'NotFoundError')) {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        usedFallbackMic = true;
      } catch (fallbackErr) {
        err = fallbackErr;
      }
    }
    if (!stream) {
      if (seq !== dictationSeq) return;
      dictState = 'idle';
      renderDictBar();
      const name = err?.name;
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        return flash('Microphone access was denied or blocked by browser or page Permissions-Policy.');
      }
      if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        return flash('No microphone was found on this device.');
      }
      if (name === 'NotReadableError' || name === 'AbortError') {
        return flash('Could not start the microphone. Another app may be using it.');
      }
      return flash(err?.message || 'Could not access the microphone.');
    }
  }

  if (seq !== dictationSeq) {
    stream.getTracks().forEach((t) => t.stop());
    return;
  }
  refreshMicDevices();
  if (usedFallbackMic) flash('Selected microphone unavailable — using system default.');

  dictStream = stream;
  dictChunks = [];
  const mime = pickAudioMime();
  let recorder;
  try {
    recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
  } catch (err) {
    stream.getTracks().forEach((t) => t.stop());
    dictStream = null;
    dictState = 'idle';
    renderDictBar();
    return flash(err?.message || 'Could not start audio recording.');
  }

  dictRecorder = recorder;
  dictStartAt = Date.now();
  dictState = 'recording';
  renderDictBar();
  startAudioMeter(stream);
  dictTick = setInterval(updateDictClock, 1000);
  dictTimer = setTimeout(() => {
    if (seq === dictationSeq && dictRecorder && dictRecorder.state !== 'inactive') dictRecorder.stop();
  }, 180_000);

  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) dictChunks.push(e.data);
  };
  recorder.onerror = () => {
    if (seq !== dictationSeq) return;
    cancelDictation();
    flash('Recording failed. Try again.');
  };
  recorder.onstop = async () => {
    const chunks = dictChunks.slice();
    const mimeType = recorder.mimeType || mime || 'audio/webm';
    const originChatId = dictOriginChat;
    stopDictMedia();
    if (seq !== dictationSeq) return;

    const blob = new Blob(chunks, { type: mimeType });
    if (!blob.size) {
      dictState = 'idle';
      renderDictBar();
      return flash('No audio was recorded. Try speaking again.');
    }

    const selStart = input.selectionStart ?? input.value.length;
    const selEnd = input.selectionEnd ?? input.value.length;
    const before = input.value.slice(Math.max(0, selStart - 1500), selStart);
    const after = input.value.slice(selEnd, selEnd + 1500);

    dictState = 'transcribing';
    renderDictBar();

    let audioBase64;
    try {
      audioBase64 = await blobToBase64(blob);
    } catch (err) {
      if (seq !== dictationSeq) return;
      dictState = 'idle';
      renderDictBar();
      return flash(err.message);
    }
    if (seq !== dictationSeq) return;

    const ac1 = new AbortController();
    dictAbort = ac1;
    let raw = '';
    try {
      const res = await fetch(new URL('api/dictate', BASE), {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ audioBase64, mimeType }),
        signal: ac1.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (seq !== dictationSeq) return;
      if (!res.ok) {
        dictAbort = null;
        dictState = 'idle';
        renderDictBar();
        if (data.code === 'not_configured') return openDictationSetup();
        return flash(data.error || `Transcription failed (${res.status}).`);
      }
      raw = String(data.raw ?? '').trim();
    } catch (err) {
      if (seq !== dictationSeq) return;
      dictAbort = null;
      dictState = 'idle';
      renderDictBar();
      return flash(err?.message || 'Transcription failed.');
    }

    if (!raw) {
      return finishDictation(seq, '', { notice: 'No speech was detected in the recording.', originChatId });
    }
    if (state.dictation?.cleanup === false) {
      return finishDictation(seq, raw, { raw, cleaned: false, originChatId });
    }

    dictRaw = raw;
    dictState = 'cleaning';
    renderDictBar();
    const ac2 = new AbortController();
    dictAbort = ac2;
    try {
      const res = await fetch(new URL('api/dictate/clean', BASE), {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ raw, before, after, chatId: originChatId }),
        signal: ac2.signal,
      });
      if (seq !== dictationSeq) return;
      if (!res.ok) {
        return finishDictation(seq, raw, { raw, cleaned: false, notice: 'Used raw transcript (cleanup unavailable).', originChatId });
      }
      const data = await res.json().catch(() => null);
      if (seq !== dictationSeq) return;
      if (!data || typeof data.text !== 'string') {
        return finishDictation(seq, raw, { raw, cleaned: false, notice: 'Used raw transcript (cleanup unavailable).', originChatId });
      }
      const notice = !data.cleaned && data.cleanupError ? `Used raw transcript (${data.cleanupError})` : null;
      return finishDictation(seq, data.text, { raw, cleaned: Boolean(data.cleaned), notice, originChatId });
    } catch {
      if (seq !== dictationSeq) return;
      return finishDictation(seq, raw, { raw, cleaned: false, notice: 'Used raw transcript (cleanup unavailable).', originChatId });
    }
  };
  recorder.start();
}

// An always-on-top window, so the chat stays above a game or another app.
async function float() {
  if (host.ownerDocument !== document) return host.ownerDocument.defaultView.close();
  setHistory(false);
  const pip = await window.documentPictureInPicture.requestWindow({ width: 400, height: 620 });
  pip.document.title = 'ScreenSquire';
  pip.document.body.style.margin = '0';
  pip.document.body.append(host);
  root.classList.add('full');
  applyTheme();
  const relayout = () => {
    layout.sync();
    updateDockBtn(); // hidden in the floating window
    settings?.draw();
  };
  relayout();
  pip.addEventListener('keydown', onShortcut, true);
  pip.addEventListener('pagehide', () => {
    setHistory(false);
    cancelDictation();
    document.body.append(host);
    root.classList.toggle('full', companion);
    relayout();
  });
}

// ---------- start ----------
addEventListener('keydown', onShortcut, true);
addEventListener('pagehide', () => {
  if (!companion && pageId) keep(sessionStorage, 'pageId', pageId);
  cancelDictation();
  clearPendingTurn();
  stopActiveWatch({ finalize: false });
  verifyStore.clearAll();
});
addEventListener('pageshow', (e) => {
  if (e.persisted && !companion) keep(sessionStorage, 'pageId', null);
});
if (!companion) {
  onNavigation(() => sendTabMeta());
  addEventListener('blur', () => sendTabMeta());
  document.addEventListener('visibilitychange', () => {
    sendTabMeta();
    if (!ws && main.hidden && document.visibilityState === 'visible') initPresence();
  });
}
applyPrefs(prefs);
fetch(new URL('prefs', BASE)).then((r) => r.json()).then((p) => unsaved || applyPrefs(p), () => {});
addEventListener('focus', () => {
  sendTabMeta();
  if (!companion && !ws && main.hidden) initPresence();
  if (!main.hidden && !sheet && chatJoined) post({ t: 'git' }); // branches can change outside the chat
});
renderChips();
renderBar();
renderLog();
const mount = () => {
  document.body.append(host);
  const open = companion || load(sessionStorage, 'open') === '1';
  setOpen(open);
  if (open || companion) return;
  if (hadActiveChatOnBoot) connect({ join: true });
  else initPresence({ force: true });
};
if (document.body) mount();
else addEventListener('DOMContentLoaded', mount);
