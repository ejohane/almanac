import type { ConsentDescription } from '@cloudflare/workers-oauth-provider';

export const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escape(title)}</title><style>
:root{color-scheme:light dark;--bg:#f6f4ef;--card:#fff;--ink:#22201c;--soft:#6b665c;--line:#ddd8cc;--accent:#2f5d50;--on:#fff;--bad:#a3341f}
@media(prefers-color-scheme:dark){:root{--bg:#1a1916;--card:#24221e;--ink:#ece8df;--soft:#a8a294;--line:#3a372f;--accent:#7fb8a6;--on:#14211d;--bad:#ee8f7b}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:17px/1.5 system-ui,sans-serif;min-height:100vh;display:grid;place-items:center;padding:20px}
main{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:28px;width:100%;max-width:460px}
h1{font:600 24px/1.25 Georgia,serif;margin:0 0 12px}p{margin:0 0 14px}.soft{color:var(--soft);font-size:15px}.bad{color:var(--bad)}
label{display:block;font-size:15px;margin:14px 0 6px}input,textarea{width:100%;font:inherit;color:inherit;background:var(--bg);border:1px solid var(--line);border-radius:9px;padding:11px}
button{font:inherit;font-weight:600;border:0;border-radius:9px;padding:12px 18px;margin-top:18px;background:var(--accent);color:var(--on);cursor:pointer}
a.button{display:inline-block;font-weight:600;text-decoration:none;border-radius:9px;padding:12px 18px;background:var(--accent);color:var(--on)}
button.plain{background:none;color:var(--soft);font-weight:400}button:disabled{opacity:.5}:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
code{overflow-wrap:anywhere;background:var(--bg);padding:2px 6px;border-radius:5px}progress{width:100%;margin-top:16px}</style></head><body><main>${body}</main></body></html>`;
}

/** Headers for every page: no framing, no caching, no leaking of link tokens to other sites. */
export function html(body: string, status = 200, script?: string): Response {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'${script ? `; script-src 'nonce-${script}'` : ''}`,
    },
  });
}

export function messagePage(title: string, text: string): string {
  return page(title, `<h1>${escape(title)}</h1><p>${escape(text)}</p>`);
}

const USERNAME = '<input type="text" name="username" value="almanac" autocomplete="username" hidden>';

export function setupPage(name: string, nonce: string, problem?: string): string {
  return page(
    'Set up Almanac',
    `<h1>Set up your Almanac</h1><p>Choose a passphrase. You enter it when you connect an AI agent to your memory, so save it in your password manager.</p>
${problem ? `<p class="bad" role="alert">${escape(problem)}</p>` : ''}
<form method="post">${USERNAME}
<label for="name">Your name, as agents should refer to you</label><input id="name" name="name" value="${escape(name)}" required maxlength="60" autocomplete="given-name">
<label for="passphrase">Passphrase, at least 12 characters</label><input id="passphrase" name="passphrase" type="password" minlength="12" maxlength="200" required autocomplete="new-password">
<label for="again">Passphrase again</label><input id="again" name="again" type="password" minlength="12" maxlength="200" required autocomplete="new-password">
<input type="hidden" name="timezone" id="timezone"><button>Save</button></form>
<script nonce="${nonce}">document.getElementById('timezone').value=Intl.DateTimeFormat().resolvedOptions().timeZone||''</script>`,
  );
}

export function setupDonePage(mcpUrl: string): string {
  const install = `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Almanac&connectorUrl=${encodeURIComponent(mcpUrl)}`;
  return page(
    'Almanac is yours',
    `<h1>Almanac is yours</h1><p>Your passphrase is saved. Now add Almanac to Claude. The form is already filled in: choose Add, then Connect, and enter your passphrase when Claude brings you back here.</p>
<p><a class="button" href="${escape(install)}">Add to Claude</a></p>
<p class="soft">For other agents, the address is <code>${escape(mcpUrl)}</code></p>`,
  );
}

export function consentPage(details: ConsentDescription, handle: string, problem?: string): string {
  const origin = details.clientDomain
    ? `It is published by <strong>${escape(details.clientDomain)}</strong>.`
    : 'The app gave this name itself, so check the address below.';
  return page(
    `Connect ${details.clientName}`,
    `<h1>Let ${escape(details.clientName)} use your memory?</h1>
<p>It will be able to read everything in your Almanac, add to it, and remove things. ${origin}</p>
<p>Access goes to <strong>${escape(details.redirectHost)}</strong>.</p>
${details.redirectIsLoopback ? '<p class="bad">That is an app on this computer. Continue only if you just started connecting it yourself.</p>' : ''}
${problem ? `<p class="bad" role="alert">${escape(problem)}</p>` : ''}
<form method="post">${USERNAME}<input type="hidden" name="handle" value="${escape(handle)}">
<label for="passphrase">Your Almanac passphrase</label><input id="passphrase" name="passphrase" type="password" autocomplete="current-password" autofocus>
<button name="decision" value="approve">Connect</button> <button class="plain" name="decision" value="deny" formnovalidate>Cancel</button></form>`,
  );
}

export function uploadPage(title: string, nonce: string): string {
  return page(
    'Add to Almanac',
    `<h1>Add a file to your memory</h1><p>${escape(title)}</p><form id="form">
<label for="file">File</label><input id="file" type="file" required>
<label for="note">What is it? (optional, helps you find it later)</label><textarea id="note" rows="3" maxlength="2000"></textarea>
<button id="send">Upload</button><progress id="bar" max="1" value="0" hidden></progress><p id="status" role="status" class="soft"></p></form>
<script nonce="${nonce}">
const $=id=>document.getElementById(id),base=location.pathname.replace(/\\/$/,''),PART=20*1024*1024;
async function call(path,init){for(let i=0;;i++){try{const r=await fetch(base+path,init);if(r.ok)return r.json();const t=await r.text();if(r.status<500||i>2)throw Object.assign(new Error(t),{final:true})}catch(e){if(e.final||i>2)throw e}await new Promise(r=>setTimeout(r,1000*2**i))}}
$('form').addEventListener('submit',async e=>{e.preventDefault();const f=$('file').files[0];if(!f)return;$('send').disabled=true;$('bar').hidden=false;$('status').textContent='Uploading…';
try{const s=await call('/start',{method:'POST',body:JSON.stringify({name:f.name,type:f.type,size:f.size})});const parts=[];
for(let n=1,at=0;at<f.size;n++,at+=PART){parts.push(await call('/part?id='+s.id+'&upload='+encodeURIComponent(s.upload)+'&n='+n,{method:'PUT',body:f.slice(at,at+PART)}));$('bar').value=Math.min(1,(at+PART)/f.size)}
await call('/finish',{method:'POST',body:JSON.stringify({id:s.id,upload:s.upload,parts,name:f.name,type:f.type,note:$('note').value})});
$('form').innerHTML='<p>Saved. You can close this page.</p>'}catch(err){$('status').textContent=err.message||'The upload failed. Try again.';$('send').disabled=false}});
</script>`,
  );
}
