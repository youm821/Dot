#!/usr/bin/env node
/**
 * Yappin — art voting bot for Yapper (Node.js 18+)
 * API/event loop patterned after the user's ModBot.
 *
 * Commands:
 *   !vote help
 *   !vote create <title> | [description]
 *   !vote add <poll-id> <nominee name> | <image URL>
 *   !vote remove <poll-id> <artwork #>
 *   !vote cancel
 *   !vote cast <poll-id> <nominee number>
 *   !vote list [poll-id]
 *   !vote results <poll-id>   (admins only while open)
 *   !vote end <poll-id>       (admin)
 *   !vote delete <poll-id>    (admin)
 *
 * Nominee images are currently image URLs (including a URL to an uploaded image).
 * Direct file-upload support depends on Yapper's attachment API and is not assumed.
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));
function loadEnv(file) { try { const t=fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''); for(const line of t.split(/\r?\n/)){const m=line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);if(m&&!(m[1] in process.env))process.env[m[1]]=m[2].replace(/^(['"])(.*)\1$/,'$2');}}catch{} }
loadEnv(path.join(HERE,'.env')); loadEnv(path.join(process.cwd(),'.env'));
const PREFIX = process.env.PREFIX || '!';
const EXPLICIT_URL=process.env.YAPPER_API_URL;
const API_HOSTS=['https://bots.yapper.website/api/bot/v1','https://www.yapper.website/api/bot/v1'];
let BASE_URL=(EXPLICIT_URL||API_HOSTS[0]).replace(/\/+$/,'');
const TOKEN=process.env.TOKEN;
const MAX_ENTRIES_PER_USER=Math.max(1,Number(process.env.MAX_ENTRIES_PER_USER||3));
const MAX_ENTRIES_PER_CONTEST=25;
const DATA_FILE=process.env.YAPPIN_DATA||path.join(HERE,'yappin_data.json');
const stamp=()=>new Date().toTimeString().slice(0,8), log=(...a)=>console.log(stamp(),...a), logErr=(...a)=>console.error(stamp(),'ERROR',...a), sleep=ms=>new Promise(r=>setTimeout(r,ms));
let data={polls:[],nextId:1,submissionChannelId:null,votingChannelId:null,pendingUploads:{}};
try{data=JSON.parse(fs.readFileSync(DATA_FILE,'utf8'));data.polls??=[];data.nextId??=1;data.pendingUploads??={};data.submissionChannelId??=null;data.votingChannelId??=null;for(const p of data.polls){p.nominees??=[];p.votes??={};}}catch(e){if(e.code!=='ENOENT'){logErr('Data file read error:',e.message);try{fs.copyFileSync(DATA_FILE,DATA_FILE+'.corrupt-'+Date.now());}catch{}}}
function save(){const tmp=DATA_FILE+'.tmp';fs.writeFileSync(tmp,JSON.stringify(data,null,2));fs.renameSync(tmp,DATA_FILE);schedulePush();}
// ---------- v1.4: optional remote persistence (free Upstash Redis) so data survives Render free-tier restarts ----------
const UP_URL=(process.env.UPSTASH_REDIS_REST_URL||'').replace(/\/+$/,''),UP_TOKEN=process.env.UPSTASH_REDIS_REST_TOKEN||'',UP_KEY=process.env.UPSTASH_KEY||'yappin:data';
const remoteOn=()=>!!(UP_URL&&UP_TOKEN);
async function upstash(cmd){const r=await fetch(UP_URL,{method:'POST',headers:{Authorization:`Bearer ${UP_TOKEN}`,'Content-Type':'application/json'},body:JSON.stringify(cmd),signal:AbortSignal.timeout(15000)});const j=await r.json().catch(()=>({}));if(!r.ok||j.error)throw new Error(j.error||r.statusText);return j.result;}
let pushTimer=null,pushing=false,pushAgain=false;
function schedulePush(){if(!remoteOn())return;clearTimeout(pushTimer);pushTimer=setTimeout(()=>{pushRemote().catch(()=>{});},2000);}
async function pushRemote(){if(!remoteOn())return;if(pushing){pushAgain=true;return;}pushing=true;try{do{pushAgain=false;await upstash(['SET',UP_KEY,JSON.stringify(data)]);}while(pushAgain);}catch(e){logErr('Remote backup failed:',e.message);}finally{pushing=false;}}
async function flushRemote(){clearTimeout(pushTimer);await pushRemote();}
async function restoreRemote(){if(!remoteOn()){log('Remote persistence off (set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN to keep data across restarts).');return;}try{const raw=await upstash(['GET',UP_KEY]);if(raw){const d=JSON.parse(raw);d.polls??=[];d.nextId??=1;d.pendingUploads??={};d.submissionChannelId??=null;d.votingChannelId??=null;for(const p of d.polls){p.nominees??=[];p.votes??={};}data=d;fs.writeFileSync(DATA_FILE,JSON.stringify(data,null,2));log(`Restored ${data.polls.length} poll(s) from remote backup.`);}else{log('No remote backup yet; uploading current data.');await pushRemote();}}catch(e){logErr('Remote restore failed (continuing with local data):',e.message);}}

class ApiError extends Error{constructor(method,p,status,message){super(`${method} ${p} failed (${status}): ${message}`);this.status=status;}}
async function api(method,p,body,tries=3){const res=await fetch(BASE_URL+p,{method,headers:{Authorization:`Bot ${TOKEN}`,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(40000)});const raw=await res.text();let json=null;if(raw){try{json=JSON.parse(raw);}catch{}}if(!res.ok){const retry=Number(res.headers.get('Retry-After')||0);if((res.status===429||(res.status===503&&json&&'retry_after'in json))&&retry>0&&retry<=60&&tries>1){await sleep(retry*1000);return api(method,p,body,tries-1);}throw new ApiError(method,p,res.status,json?.error||res.statusText);}return json;}
const send=(cid,content='',embeds=[],replyTo=null,components=[])=>api('POST',`/channels/${cid}/messages`,{content,embeds,components,reply_to:replyTo});
const delMessage=(cid,mid)=>api('DELETE',`/channels/${cid}/messages/${mid}`);
const cache={channels:new Map(),servers:new Map(),members:new Map()};
async function getChannel(id){id=String(id);if(cache.channels.has(id))return cache.channels.get(id);const c=(await api('GET',`/channels/${id}`)).channel;cache.channels.set(id,c);return c;}
async function getGuild(id,fresh=false){id=String(id);const cached=cache.servers.get(id);if(cached&&!fresh&&Date.now()-cached.at<60000)return cached;const [s,rr]=await Promise.all([api('GET',`/servers/${id}`),api('GET',`/servers/${id}/roles`)]);const roles=new Map((rr.roles||[]).map(r=>[String(r.id),r]));const g={id,name:s.server.name,ownerId:String(s.server.owner_id),roles,at:Date.now()};cache.servers.set(id,g);return g;}
async function getMember(g,id,fresh=false){id=String(id);const key=`${g.id}:${id}`,old=cache.members.get(key);if(old&&!fresh&&Date.now()-old.at<300000)return old.member;const d=(await api('GET',`/servers/${g.id}/members/${id}`)).member;const m={id,name:d.username,displayName:d.nickname||d.display_name||d.username,roleIds:(d.roles||[]).map(String)};cache.members.set(key,{member:m,at:Date.now()});return m;}
const isOwner=(m,g)=>g.ownerId===m.id;
const hasPerm=(m,g,p)=>m.roleIds.some(id=>{const r=g.roles.get(id);return r&&(r[p]===true||r.perms?.[p]===true);});
const canManage=(m,g)=>isOwner(m,g)||hasPerm(m,g,'manage_server')||hasPerm(m,g,'administrator');
async function guard(ctx){try{ctx.guild=await getGuild(ctx.guild.id,true);ctx.author=await getMember(ctx.guild,ctx.author.id,true);}catch(e){logErr('Permission refresh failed:',e.message);}if(!canManage(ctx.author,ctx.guild)){await ctx.reply('You need server-management permissions to do that.');return false;}return true;}

// ---------- v1.1 helpers ----------
const countFor=(p,i)=>Object.values(p.votes).filter(v=>v===i).length;
const ranking=p=>p.nominees.map((n,i)=>({n,i,count:countFor(p,i)})).filter(x=>!x.n.removed).sort((a,b)=>b.count-a.count||a.i-b.i);
const activeEntries=p=>p.nominees.filter(n=>!n.removed);
function parseDuration(s){const m=String(s||'').trim().match(/^(\d+)\s*(m|h|d|w)$/i);if(!m)return null;const ms=Number(m[1])*{m:6e4,h:36e5,d:864e5,w:6048e5}[m[2].toLowerCase()];return ms>0?ms:null;}
const fmtDate=t=>new Date(t).toUTCString().replace(/:\d\d GMT$/,' UTC');
const bar=(c,total)=>{const n=total?Math.round(c/total*10):0;return '█'.repeat(n)+'░'.repeat(10-n);};
const IMAGE_EXT=['png','jpg','jpeg','gif','webp','bmp','avif'];
function isImageAttachment(a,url){const t=String((a&&typeof a==='object'&&(a.content_type||a.mime_type||a.contentType))||'').toLowerCase();if(t.includes('/'))return t.startsWith('image/');let last='';try{last=new URL(url).pathname.split('/').pop()||'';}catch{}if(last.includes('.')){return IMAGE_EXT.includes(last.split('.').pop().toLowerCase());}return true;}
async function closePoll(p,channelId){
  if(p.status!=='open'||p.closing)return;
  p.closing=true;
  try{
    p.status='closed';p.closedAt=Date.now();save();
    await refreshPollPost(p);
    for(const n of p.nominees){if(n.postMessageId&&!n.removed){try{await api('PATCH',`/channels/${n.postChannelId}/messages/${n.postMessageId}`,{embeds:artEmbed(p,n),components:[]});}catch(e){logErr('Could not close entry post:',e.message);}}}
    const dest=String(channelId||data.votingChannelId||p.channelId||'');
    if(!dest)return;
    const rank=ranking(p),total=rank.reduce((a,x)=>a+x.count,0);
    if(!rank.length||total===0){await send(dest,`**${p.title}** (Poll #${p.id}) has ended with no votes cast.`);return;}
    const top=rank[0].count,winners=rank.filter(x=>x.count===top);
    await send(dest,formatResults(p));
    const names=winners.map(w=>`**${w.n.title||w.n.name}** by ${w.n.name}`).join(' and ');
    await send(dest,`🏆 ${winners.length>1?'It\'s a tie! Winners':'Winner'} of **${p.title}**: ${names} with ${top} vote(s)!`,[{title:'🏆 Voting has ended!',description:`${names} ${winners.length>1?'tied for first in':'won'} **${p.title}**!`,image:{url:winners[0].n.image},color:0xD97706}]);
  }finally{p.closing=false;}
}
function formatResults(p){const rank=ranking(p),total=rank.reduce((a,x)=>a+x.count,0);if(!rank.length)return 'This poll has no entries yet.';return `**Results for ${p.title} (Poll #${p.id})** — ${total} vote(s)\n`+rank.map((x,i)=>`${i+1}. ${x.n.title?`"${x.n.title}" by `:''}${x.n.name} (#${x.i+1}) ${bar(x.count,total)} **${x.count}** (${total?Math.round(x.count/total*100):0}%)`).join('\n');}
async function checkDeadlines(){purgeWebUploads();for(const p of data.polls){if(p.status==='open'&&p.endsAt&&p.endsAt<=Date.now()){log(`Poll #${p.id} reached its deadline; closing.`);try{await closePoll(p);}catch(e){logErr('Auto-close failed:',e.message);}}}}
function splitPipe(s){return s.split('|').map(x=>x.trim());}
function validImageUrl(s){try{const u=new URL(s);return ['http:','https:'].includes(u.protocol);}catch{return false;}}
function getPoll(id){return data.polls.find(p=>String(p.id)===String(id));}
function openPoll(id){const p=getPoll(id);return p&&p.status==='open'?p:null;}
function pollEmbed(p){const rows=p.nominees.map((n,i)=>n.removed?null:`${i+1}. **${n.name}** — ${countFor(p,i)} vote(s)`).filter(Boolean).join('\n')||'No nominees yet. Add nominees with `!vote add <id> name | image URL`.';return [{title:`🗳️ ${p.title}`,description:(p.description||'Vote for your favorite!')+'\n\n'+rows, color:0xD97706,footer:{text:`Poll #${p.id} • ${p.status==='open'?'Voting OPEN':'Voting CLOSED'}${p.status==='open'&&p.endsAt?' • Ends '+fmtDate(p.endsAt):''}`}}];}
async function refreshPollPost(p){if(!p.channelId||!p.messageId)return;try{await api('PATCH',`/channels/${p.channelId}/messages/${p.messageId}`,{content:'',embeds:pollEmbed(p),components:[]});}catch(e){logErr('Could not update poll message (PATCH endpoint may not be supported):',e.message);}}
function buttonRow(customId,label='🗳️ Vote'){return [{type:'row',components:[{type:'button',style:'success',label,custom_id:customId}]}];}
function artEmbed(p,n){const idx=n.index??p.nominees.indexOf(n);const votes=Object.values(p.votes).filter(v=>v===idx).length;return [{title:`🎨 ${n.title||n.name}`,description:`**Artist:** ${n.name}\n**Contest:** ${p.title}\n\n${n.description||'Vote for this artwork below!' }\n\n🗳️ **${votes} vote(s)**`,image:{url:n.image},color:0xD97706,footer:{text:`Poll #${p.id} • Artwork #${idx+1}`}}];}
async function publishArt(p,n){const dest=data.votingChannelId||p.channelId;const btn=buttonRow(`yappin_vote:${p.id}:${n.index}`);let result;
  try{result=await send(dest,process.env.IMAGE_IN_CONTENT==='1'?n.image:'',artEmbed(p,n),null,btn);}
  catch(e){logErr('Embed with image rejected, retrying with link in text:',e.message);const emb=artEmbed(p,n);delete emb[0].image;emb[0].description+=`\n\n🖼️ ${n.image}`;result=await send(dest,n.image,emb,null,btn);}
  log('Published art post, image:',n.image);
  const msg=result?.message||result;n.postMessageId=String(msg?.id||result?.id||'');n.postChannelId=String(dest);save();}
async function interactionReply(ev,type,content='',embeds=[],components){const body=type==='update'?{type,embeds}:{type,content,embeds};if(components!==undefined)body.components=components;return api('POST',`/interactions/${ev.id}/${ev.token}/callback`,body);}
const SITE_ORIGIN=(process.env.YAPPER_SITE_URL||'https://www.yapper.website').replace(/\/+$/,'');
function resolveUrl(u){if(typeof u!=='string')return null;u=u.trim();if(!u)return null;if(u.startsWith('//'))u='https:'+u;else if(u.startsWith('/'))u=SITE_ORIGIN+u;return validImageUrl(u)?u:null;}
const FILES_ORIGIN='https://files.yapper.website';
function pathUrl(bucket,v){if(typeof v!=='string'||!v.trim())return null;v=v.trim();return v.startsWith('/')?resolveUrl(v):resolveUrl(`${FILES_ORIGIN}/${bucket}/${v}`);}
function attachmentUrl(a){if(!a)return null;if(typeof a==='string')return resolveUrl(a);if(typeof a==='object'){{const r=pathUrl('attachments',a.attachment_path);if(r)return r;}for(const k of ['url','src','download_url','proxy_url','file_url','link','location','path','href']){const r=resolveUrl(a[k]);if(r)return r;}if(a.file&&typeof a.file==='object')return attachmentUrl(a.file);}return null;}
// Find the first attachment-like thing on a message event, whatever field Yapper puts it in.
function findAttachment(d){const cands=[d.attachment_path?{attachment_path:d.attachment_path}:null,d.attachment,...(Array.isArray(d.attachments)?d.attachments:[d.attachments]),...(Array.isArray(d.files)?d.files:[d.files]),...(Array.isArray(d.images)?d.images:[d.images]),d.image,d.image_url,d.file,...(typeof d.content==='string'&&/^<?https?:\/\/\S+>?$/.test(d.content.trim())?[d.content.trim().replace(/^<|>$/g,'')]:[]),...(Array.isArray(d.embeds)?d.embeds.map(e=>e&&(e.image||e.thumbnail)):[])];for(const c of cands){const u=attachmentUrl(c);if(u)return {att:c,url:u};}return null;}
const hasAttachmentField=d=>!!(d.attachment_path||/^<?https?:\/\/\S+>?$/.test(String(d.content||'').trim())||d.attachment||d.attachments&&(!Array.isArray(d.attachments)||d.attachments.length)||(Array.isArray(d.files)&&d.files.length)||d.file||d.image||d.image_url||(Array.isArray(d.images)&&d.images.length));
const interactionUid=d=>String(d.user_id??d.user?.id??d.member?.user?.id??d.member?.id??d.author_id??'');
function modalValues(d){if(d.values&&typeof d.values==='object'&&!Array.isArray(d.values))return d.values;const out={};const walk=a=>{for(const c of a||[]){if(c&&c.custom_id&&c.value!==undefined)out[c.custom_id]=c.value;if(c&&Array.isArray(c.components))walk(c.components);}};walk(d.components);walk(d.data?.components);if(d.data?.values)Object.assign(out,d.data.values);return out;}
async function handleInteraction(d){const id=d.custom_id||'';
if(id==='yappin_submit'){
  const openPolls=data.polls.filter(x=>x.status==='open'&&activeEntries(x).length<MAX_ENTRIES_PER_CONTEST);
  if(!openPolls.length)return interactionReply(d,'ephemeral','There are no open contests accepting entries right now.');
  const common=[{type:'text_input',custom_id:'artist',label:'Artist name',style:'short',required:true,max_length:100},{type:'text_input',custom_id:'art_title',label:'Artwork title',style:'short',required:true,max_length:150},{type:'text_input',custom_id:'description',label:'Description (optional)',style:'paragraph',required:false,max_length:1000},{type:'text_input',custom_id:'image_url',label:'Image link (optional)',style:'short',required:false,max_length:500,placeholder:'Leave blank to upload a file next'}];
  const cb=comps=>api('POST',`/interactions/${d.id}/${d.token}/callback`,{type:'modal',modal:{custom_id:'yappin_art_submit',title:'Submit your artwork',components:comps}});
  const picker={type:'select',custom_id:'poll_id',label:'Contest',required:true,options:openPolls.slice(0,25).map(x=>({label:`#${x.id} ${x.title}`.slice(0,100),value:String(x.id)}))};
  try{return await cb([picker,...common]);}
  catch(e){if(e.status!==400)throw e;logErr('Select modal rejected, falling back to text box:',e.message);
    return cb([{type:'text_input',custom_id:'poll_id',label:'Contest / poll number',style:'short',required:true,placeholder:`Open: ${openPolls.map(x=>'#'+x.id).join(', ')}`.slice(0,100)},...common]);}
}
if(d.type==='modal_submit'||id==='yappin_art_submit'){const vals=modalValues(d);const rawPoll=vals.poll_id??vals.pollId??'';const pollId=String(Array.isArray(rawPoll)?rawPoll[0]:rawPoll).replace(/^#/,'').trim();const artist=String(vals.artist||'').trim();const title=String(vals.art_title||vals.title||'').trim();const description=String(vals.description||'').trim();const imgRaw=String((Array.isArray(vals.image_url)?vals.image_url[0]:vals.image_url)||'').trim();const uid=interactionUid(d);if(!uid)return interactionReply(d,'ephemeral','Could not identify you. Please try again.');const p=openPoll(pollId);if(!p)return interactionReply(d,'ephemeral','That contest is not open. Please submit again with an open contest number.');if(!artist||!title)return interactionReply(d,'ephemeral','Artist name and artwork title are required.');if(p.nominees.filter(x=>!x.removed&&x.userId===uid).length>=MAX_ENTRIES_PER_USER)return interactionReply(d,'ephemeral',`You already have ${MAX_ENTRIES_PER_USER} entr${MAX_ENTRIES_PER_USER===1?'y':'ies'} in this contest (the limit).`);if(activeEntries(p).length>=MAX_ENTRIES_PER_CONTEST)return interactionReply(d,'ephemeral','This contest has reached its entry limit.');if(imgRaw){const link=resolveUrl(imgRaw);if(!link)return interactionReply(d,'ephemeral','That image link does not look valid. It must start with https:// (or leave it blank and upload a file instead).');await interactionReply(d,'ephemeral',`Posting **${title}**...`);try{await finishSubmission(p,uid,{artist:artist.slice(0,100),title:title.slice(0,150),description:description.slice(0,1000)},link);await interactionReply(d,'ephemeral',`Your artwork **${title}** was posted in the voting channel!`);}catch(e){logErr('Link submission failed:',e.message);try{await interactionReply(d,'ephemeral',`Sorry, posting failed: ${e.message}`);}catch{}}return;}if(!data.submissionChannelId)return interactionReply(d,'ephemeral','The submission channel is not configured yet.');data.pendingUploads[uid]={pollId:p.id,artist:artist.slice(0,100),title:title.slice(0,150),description:description.slice(0,1000),createdAt:Date.now(),channelId:String(data.submissionChannelId)};save();const upLink=createWebUpload(uid,{pollId:p.id,artist:artist.slice(0,100),title:title.slice(0,150),description:description.slice(0,1000)});if(upLink)return interactionReply(d,'ephemeral',`Your form is saved for **${title}**. **Upload your image here:** ${upLink}\nThe link works once and expires in 10 minutes. You can also upload the image or paste an image link as your next message in the submissions channel.`);return interactionReply(d,'ephemeral',`Your form is saved for **${title}**. Now upload your artwork **or paste an image link** as your next message in the submissions channel. You have 10 minutes.`);}
const m=id.match(/^yappin_vote:(\d+):(\d+)$/);if(!m)return;const p=openPoll(m[1]);if(!p)return interactionReply(d,'ephemeral','This contest is closed.');const index=Number(m[2]),n=p.nominees[index];if(!n||n.removed)return interactionReply(d,'ephemeral','That artwork is no longer available.');const voter=interactionUid(d);if(!voter)return interactionReply(d,'ephemeral','Could not identify you. Please try again.');if(p.votes[voter]!==undefined)return interactionReply(d,'ephemeral','You have already voted in this contest.');p.votes[voter]=index;save();await interactionReply(d,'ephemeral',`Your vote for **${n.title||n.name}** has been recorded!`);const count=Object.values(p.votes).filter(v=>v===index).length;try{await interactionReply(d,'update','',artEmbed(p,n));}catch(e){logErr('Update callback failed, trying PATCH:',e.message);try{await api('PATCH',`/channels/${n.postChannelId||data.votingChannelId||p.channelId}/messages/${n.postMessageId}`,{embeds:artEmbed(p,n),components:buttonRow(`yappin_vote:${p.id}:${n.index}`)});}catch(e2){logErr('Vote post refresh failed:',e2.message);}}}
async function finishSubmission(p,uid,f,url){const n={name:f.artist,title:f.title,description:f.description||'',image:url,userId:uid,createdAt:Date.now(),index:p.nominees.length};p.nominees.push(n);save();await publishArt(p,n);return n;}
async function handleUpload(ev){const d=ev.data,uid=String(d.author_id),pending=data.pendingUploads[uid];if(!pending|| (pending.channelId&&String(d.channel_id)!==pending.channelId))return;const found=findAttachment(d);if(!found){logErr('Upload had no usable image URL. Raw message data:',JSON.stringify(d).slice(0,1500));await send(d.channel_id,'I got your file but couldn\'t read an image link from it. Please try uploading it again (PNG, JPG, GIF or WebP).',[],d.id);return;}const att=found.att,url=found.url;log('Upload image URL:',url);if(!isImageAttachment(att,url)){await send(d.channel_id,'That file doesn\'t look like an image. Please upload a PNG, JPG, GIF or WebP (your form is still saved).',[],d.id);return;}const p=getPoll(pending.pollId);if(!p||p.status!=='open'){delete data.pendingUploads[uid];save();return;}if(p.nominees.filter(x=>!x.removed&&x.userId===uid).length>=MAX_ENTRIES_PER_USER){delete data.pendingUploads[uid];save();await send(d.channel_id,`You've reached the limit of ${MAX_ENTRIES_PER_USER} entr${MAX_ENTRIES_PER_USER===1?'y':'ies'} for this contest.`);return;}const n={name:pending.artist,title:pending.title,description:pending.description||'',image:url,userId:uid,createdAt:Date.now(),index:p.nominees.length};if(activeEntries(p).length>=MAX_ENTRIES_PER_CONTEST){delete data.pendingUploads[uid];save();await send(d.channel_id,'This contest has reached the 25-artwork limit.');return;}p.nominees.push(n);delete data.pendingUploads[uid];save();await publishArt(p,n);await send(d.channel_id,`Your artwork **${n.title}** was posted in the voting channel!`);}

async function postPoll(ctx,p){const destination=data.votingChannelId||ctx.channelId;const result=await send(destination,'',pollEmbed(p));const msg=result?.message||result;const id=msg?.id||result?.id;if(id)p.messageId=String(id);p.channelId=String(destination);save();}
async function showResults(ctx,p){return ctx.reply(formatResults(p));}
async function runVote(ctx,rest){const [rawSub,...parts]=rest.trim().split(/\s+/);const sub=rawSub?.toLowerCase();const arg=parts.join(' ');if(!sub||sub==='help')return ctx.reply('**Yappin voting commands**\n`!vote setup <submission channel ID> <voting channel ID>` (admin)\n`!vote create <title> | [description] | [length e.g. 3d, 12h, 30m]` (admin)\n`!vote submit <poll-id> Artist | Title | [image link]` (in submission channel; or use the Submit Art button)\n`!vote cancel` — cancel your pending submission\n`!vote add <poll-id> <name> | <image URL>` (admin)\n`!vote remove <poll-id> <artwork #>` (admin)\n`!vote cast <poll-id> <number>`\n`!vote list [poll-id]`\n`!vote results <poll-id>` (admin while open)\n`!vote end <poll-id>` (admin)\n`!vote delete <poll-id>` (admin)');
if(sub==='setup'){if(!(await guard(ctx)))return;const ids=arg.trim().split(/\s+/);if(ids.length<2)return ctx.reply('Usage: `!vote setup <submission-channel-id> <voting-channel-id>`');data.submissionChannelId=String(ids[0]);data.votingChannelId=String(ids[1]);save();if(data.panelChannelId&&data.panelMessageId){try{await delMessage(data.panelChannelId,data.panelMessageId);}catch{}}const panel=await send(data.submissionChannelId,'**🎨 Art Contest Submissions**\nClick **Submit Art** to fill out the entry form. You can paste an image link in the form, or upload your image as your next message in this channel.',[],null,buttonRow('yappin_submit','🎨 Submit Art'));const panelMsg=panel?.message||panel;const panelId=panelMsg?.id||panel?.id;if(panelId){data.panelChannelId=data.submissionChannelId;data.panelMessageId=String(panelId);save();}return ctx.reply('Submission and voting channels configured.');}
if(sub==='submit'){const m=arg.match(/^(\d+)\s+(.+)$/);if(!m)return ctx.reply('Usage: `!vote submit <poll-id> Artist Name | Artwork Title`');const p=openPoll(m[1]);if(!p)return ctx.reply('That contest is not open.');const [artist,title,linkRaw]=splitPipe(m[2]);if(!artist||!title)return ctx.reply('Enter both artist name and artwork title separated by `|`.');if(!data.submissionChannelId||String(ctx.channelId)!==String(data.submissionChannelId))return ctx.reply('Please submit in the configured submissions channel.');if(linkRaw){const link=resolveUrl(linkRaw);if(!link)return ctx.reply('That image link is not valid. It must start with https://');const uid0=String(ctx.author.id);if(p.nominees.filter(x=>!x.removed&&x.userId===uid0).length>=MAX_ENTRIES_PER_USER)return ctx.reply(`You already have ${MAX_ENTRIES_PER_USER} entries in this contest (the limit).`);if(activeEntries(p).length>=MAX_ENTRIES_PER_CONTEST)return ctx.reply('This contest has reached its entry limit.');await finishSubmission(p,uid0,{artist:artist.slice(0,100),title:title.slice(0,150)},link);return ctx.reply(`Your artwork **${title}** was posted in the voting channel!`);}data.pendingUploads[String(ctx.author.id)]={pollId:p.id,artist:artist.slice(0,100),title:title.slice(0,150),createdAt:Date.now()};save();return ctx.reply(`Upload your artwork as your next message in this channel for **${title}** by **${artist}**. You have 10 minutes.`);}
if(sub==='create'){if(!(await guard(ctx)))return;const [title,description='',length='']=splitPipe(arg);if(!title)return ctx.reply('Usage: `!vote create Title | optional description | optional length (3d, 12h, 30m)`');let endsAt=null;if(length){const ms=parseDuration(length);if(!ms)return ctx.reply('Couldn\'t read that length. Use a number plus m, h, d or w, e.g. `3d` or `12h`.');endsAt=Date.now()+ms;}const p={id:data.nextId++,title:title.slice(0,200),description:description.slice(0,1000),status:'open',endsAt,createdBy:ctx.author.id,createdAt:Date.now(),channelId:String(ctx.channelId),messageId:null,nominees:[],votes:{}};data.polls.push(p);save();await postPoll(ctx,p);return ctx.reply(`Created poll **#${p.id}**: ${p.title}.${endsAt?` Voting closes automatically ${fmtDate(endsAt)}.`:''} Add nominees with \`!vote add ${p.id} Name | image URL\`.`);}
if(sub==='add'){if(!(await guard(ctx)))return;const m=arg.match(/^(\d+)\s+(.+)$/);if(!m)return ctx.reply('Usage: `!vote add <poll-id> <nominee name> | <image URL>`');const p=openPoll(m[1]);if(!p)return ctx.reply('That poll was not found or is closed.');const [name,image]=splitPipe(m[2]);if(!name||!image||!validImageUrl(image))return ctx.reply('Provide a nominee name and valid image URL: `!vote add 1 Artist Name | https://...`');if(p.nominees.length>=25)return ctx.reply('This poll already has 25 nominees (the limit).');p.nominees.push({name:name.slice(0,100),image});save();await refreshPollPost(p);await send(ctx.channelId,`Added **${name}** to poll #${p.id}.`,[{title:name,description:`Nominee #${p.nominees.length} for **${p.title}**`,image:{url:image},color:0xD97706}]);return ctx.reply(`Nominee #${p.nominees.length} added to poll #${p.id}.`);}
if(sub==='cast'){const m=arg.match(/^(\d+)\s+(\d+)$/);if(!m)return ctx.reply('Usage: `!vote cast <poll-id> <nominee number>`');const p=openPoll(m[1]);if(!p)return ctx.reply('That poll is not open.');if(!p.nominees.length)return ctx.reply('There are no nominees yet.');const index=Number(m[2])-1;if(index<0||index>=p.nominees.length||p.nominees[index].removed)return ctx.reply(`Choose a valid nominee number (1 to ${p.nominees.length}).`);if(p.votes[ctx.author.id]!==undefined)return ctx.reply('You have already voted in this poll. Votes cannot be changed.');p.votes[ctx.author.id]=index;save();await refreshPollPost(p);return ctx.reply(`Your vote for **${p.nominees[index].name}** in poll #${p.id} has been recorded!`);}
if(sub==='list'){const id=parts[0];const polls=id?[getPoll(id)].filter(Boolean):data.polls;return ctx.reply(polls.length?polls.map(p=>`**#${p.id} ${p.title}** — ${p.status}${p.status==='open'&&p.endsAt?` (ends ${fmtDate(p.endsAt)})`:''} — ${activeEntries(p).length} entr${activeEntries(p).length===1?'y':'ies'} — ${Object.keys(p.votes).length} vote(s)`).join('\n'):'No polls found.');}
if(sub==='results'){const p=getPoll(parts[0]);if(!p)return ctx.reply('Poll not found.');if(p.status==='open'&&!(await guard(ctx)))return;return showResults(ctx,p);}
if(sub==='end'){if(!(await guard(ctx)))return;const p=getPoll(parts[0]);if(!p)return ctx.reply('Poll not found.');if(p.status!=='open')return ctx.reply('That poll is already closed.');return closePoll(p,ctx.channelId);}
if(sub==='cancel'){const uid=String(ctx.author.id);if(!data.pendingUploads[uid])return ctx.reply('You have no pending submission.');delete data.pendingUploads[uid];save();return ctx.reply('Your pending submission was cancelled.');}
if(sub==='remove'){if(!(await guard(ctx)))return;const m=arg.match(/^(\d+)\s+(\d+)$/);if(!m)return ctx.reply('Usage: `!vote remove <poll-id> <artwork number>`');const p=getPoll(m[1]);if(!p)return ctx.reply('Poll not found.');const idx=Number(m[2])-1,n=p.nominees[idx];if(!n||n.removed)return ctx.reply('That artwork was not found.');n.removed=true;removeUploadFor(n.image);for(const k of Object.keys(p.votes))if(p.votes[k]===idx)delete p.votes[k];save();if(n.postMessageId){try{await delMessage(n.postChannelId,n.postMessageId);}catch(e){logErr('Could not delete entry post:',e.message);}}await refreshPollPost(p);return ctx.reply(`Removed artwork #${idx+1} (**${n.title||n.name}**) from poll #${p.id}. Anyone who voted for it can vote again.`);}
if(sub==='delete'){if(!(await guard(ctx)))return;const id=parts[0];const p=getPoll(id);if(!p)return ctx.reply('Poll not found.');for(const n of p.nominees){removeUploadFor(n.image);if(n.postMessageId&&!n.removed){try{await delMessage(n.postChannelId,n.postMessageId);}catch{}}}if(p.messageId&&p.channelId){try{await delMessage(p.channelId,p.messageId);}catch{}}data.polls=data.polls.filter(x=>x!==p);save();return ctx.reply(`Deleted poll #${id}.`);}
return ctx.reply('Unknown vote command. Use `!vote help`.');}
async function handleMessage(ev){const d=ev.data;if(ev.author_bot||String(d.author_id)===String(me.id))return;const channel=await getChannel(d.channel_id);if(!channel.server_id)return;const guild=await getGuild(channel.server_id);const author=await getMember(guild,d.author_id);const ctx={guild,author,channelId:String(d.channel_id),messageId:String(d.id),content:d.content||'',reply:text=>send(d.channel_id,text,[],d.id),del:()=>delMessage(d.channel_id,d.id)};if(String(ctx.channelId)===String(data.submissionChannelId)&&hasAttachmentField(d)){const pending=data.pendingUploads[String(d.author_id)];if(pending&&Date.now()-pending.createdAt<=600000){await handleUpload(ev);return;}if(pending){delete data.pendingUploads[String(d.author_id)];save();await ctx.reply('Your submission form expired (10 minute limit). Please click **Submit Art** again.');return;}}if(!ctx.content.startsWith(PREFIX))return;const [cmd,...rest]=ctx.content.slice(PREFIX.length).trim().split(/\s+/);if(cmd?.toLowerCase()!=='vote')return;try{await runVote(ctx,rest.join(' '));}catch(e){logErr('Vote command error:',e);await ctx.reply(`Something went wrong: ${e.message}`);}}
function dispatch(ev){if(ev.type==='message')handleMessage(ev).catch(e=>logErr('Unhandled message error:',e));else if(ev.type==='interaction')handleInteraction(ev.data).catch(e=>logErr('Unhandled interaction error:',e));}


// ---------- v1.6: file uploads (admin panel) ----------
// Images are stored in UPLOAD_DIR and served from /uploads/<name>, so embeds always have a link the bot controls.
const UPLOAD_DIR=process.env.YAPPIN_UPLOADS||path.join(path.dirname(DATA_FILE),'uploads');
const MAX_UPLOAD=8*1024*1024,REMOTE_IMG_MAX=700*1024;
const IMG_MIME={png:'image/png',jpg:'image/jpeg',gif:'image/gif',webp:'image/webp'};
const UPLOAD_RE=/^([a-f0-9]{24})\.(png|jpg|gif|webp)$/;
function sniffImage(b){if(b.length<12)return null;if(b[0]===0x89&&b.toString('latin1',1,4)==='PNG')return 'png';if(b[0]===0xFF&&b[1]===0xD8&&b[2]===0xFF)return 'jpg';if(b.toString('latin1',0,3)==='GIF')return 'gif';if(b.toString('latin1',0,4)==='RIFF'&&b.toString('latin1',8,12)==='WEBP')return 'webp';return null;}
function readRaw(req,max){return new Promise((ok,no)=>{const parts=[];let n=0;req.on('data',c=>{n+=c.length;if(n>max){parts.length=0;req.pause();no(new Error(`File is too large (limit ${Math.round(max/1048576)} MB).`));return;}parts.push(c);});req.on('end',()=>ok(Buffer.concat(parts)));req.on('error',no);});}
const upKey=name=>'yappin:img:'+name;
function publicBase(req){const env=(process.env.PUBLIC_URL||process.env.RENDER_EXTERNAL_URL||'').replace(/\/+$/,'');if(env)return env;const proto=String(req.headers['x-forwarded-proto']||'http').split(',')[0].trim();return `${proto}://${req.headers.host}`;}
async function saveUpload(buf,ext){fs.mkdirSync(UPLOAD_DIR,{recursive:true});const name=crypto.randomBytes(12).toString('hex')+'.'+ext;fs.writeFileSync(path.join(UPLOAD_DIR,name),buf);if(remoteOn()&&buf.length<=REMOTE_IMG_MAX){try{await upstash(['SET',upKey(name),buf.toString('base64')]);}catch(e){logErr('Remote image backup failed:',e.message);}}return name;}
function removeUploadFor(url){const m=String(url||'').match(/\/uploads\/([a-f0-9]{24}\.(?:png|jpg|gif|webp))$/);if(!m)return;fs.unlink(path.join(UPLOAD_DIR,m[1]),()=>{});if(remoteOn())upstash(['DEL',upKey(m[1])]).catch(()=>{});}
async function serveUpload(name,res){
  const m=name.match(UPLOAD_RE);if(!m){res.writeHead(404,{'Content-Type':'text/plain'});return res.end('Not found');}
  let buf=null;try{buf=fs.readFileSync(path.join(UPLOAD_DIR,name));}catch{}
  if(!buf&&remoteOn()){try{const b64=await upstash(['GET',upKey(name)]);if(b64){buf=Buffer.from(b64,'base64');fs.mkdirSync(UPLOAD_DIR,{recursive:true});fs.writeFileSync(path.join(UPLOAD_DIR,name),buf);}}catch{}}
  if(!buf){res.writeHead(404,{'Content-Type':'text/plain'});return res.end('Not found');}
  res.writeHead(200,{'Content-Type':IMG_MIME[m[2]],'Content-Length':buf.length,'Cache-Control':'public, max-age=31536000, immutable','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; sandbox"});res.end(buf);
}
const hdrText=(req,k,max)=>{let v=String(req.headers[k]||'');try{v=decodeURIComponent(v);}catch{}return v.trim().slice(0,max);};

// ---------- v1.7: upload link (a real file picker for the Submit Art form) ----------
const WEB_UPLOAD_MS=10*60*1000;
const siteBase=()=>(process.env.PUBLIC_URL||process.env.RENDER_EXTERNAL_URL||'').replace(/\/+$/,'');
function createWebUpload(uid,f){const base=siteBase();if(!base)return null;data.webUploads??={};const token=crypto.randomBytes(12).toString('hex');for(const k of Object.keys(data.webUploads))if(data.webUploads[k].uid===uid)delete data.webUploads[k];data.webUploads[token]={uid,...f,createdAt:Date.now()};save();return `${base}/submit/${token}`;}
function liveWebUpload(t){const w=data.webUploads?.[t];if(!w)return null;if(Date.now()-w.createdAt>WEB_UPLOAD_MS){delete data.webUploads[t];save();return null;}return w;}
function purgeWebUploads(){if(!data.webUploads)return;let n=0;for(const k of Object.keys(data.webUploads))if(Date.now()-data.webUploads[k].createdAt>WEB_UPLOAD_MS){delete data.webUploads[k];n++;}if(n)save();}
async function submitRoute(req,res,url){
  const out=(code,o,extra={})=>{res.writeHead(code,{'Content-Type':'application/json','Cache-Control':'no-store',...extra});res.end(JSON.stringify(o));};
  const parts=url.split('/').filter(Boolean);   // ['submit',token] or ['submit','api',token]
  const api=parts[1]==='api',token=api?parts[2]:parts[1];
  if(!token||!/^[a-f0-9]{24}$/.test(token))return out(404,{error:'Not found'});
  if(!api){
    if(req.method!=='GET')return out(405,{error:'Method not allowed'});
    return fs.readFile(path.join(HERE,'public','submit.html'),(err,buf)=>{if(err){res.writeHead(404,{'Content-Type':'text/plain'});return res.end('public/submit.html is missing.');}res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Frame-Options':'DENY','Referrer-Policy':'no-referrer','X-Robots-Tag':'noindex','Content-Security-Policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' blob: data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"});res.end(buf);});
  }
  const w=liveWebUpload(token);
  const gone='This upload link has expired or was already used. Click Submit Art in Yapper to get a new one.';
  if(req.method==='GET'){if(!w)return out(410,{error:gone});const p=getPoll(w.pollId);return out(200,{artist:w.artist,title:w.title,contest:p?p.title:'',maxMb:Math.round(MAX_UPLOAD/1048576)});}
  if(req.method!=='POST')return out(405,{error:'Method not allowed'});
  if(!w)return out(410,{error:gone});
  const p=getPoll(w.pollId);
  if(!p||p.status!=='open')return out(400,{error:'That contest is closed.'});
  if(p.nominees.filter(x=>!x.removed&&x.userId===w.uid).length>=MAX_ENTRIES_PER_USER)return out(400,{error:`You already have ${MAX_ENTRIES_PER_USER} entr${MAX_ENTRIES_PER_USER===1?'y':'ies'} in this contest (the limit).`});
  if(activeEntries(p).length>=MAX_ENTRIES_PER_CONTEST)return out(400,{error:'This contest has reached its entry limit.'});
  if(!(data.votingChannelId||p.channelId))return out(400,{error:'The voting channel is not set up yet. Ask a server manager.'});
  let buf;try{buf=await readRaw(req,MAX_UPLOAD);}catch(e){res.once('finish',()=>req.destroy());return out(413,{error:e.message},{Connection:'close'});}
  const ext=sniffImage(buf);if(!ext)return out(400,{error:'That file is not a PNG, JPG, GIF or WebP image.'});
  if(!liveWebUpload(token))return out(410,{error:gone});
  delete data.webUploads[token];delete data.pendingUploads[w.uid];save();   // one use only
  const name=await saveUpload(buf,ext),imgUrl=publicBase(req)+'/uploads/'+name;
  try{await finishSubmission(p,w.uid,{artist:w.artist,title:w.title,description:w.description||''},imgUrl);}
  catch(e){const bad=p.nominees.find(x=>x.image===imgUrl);if(bad){bad.removed=true;save();}removeUploadFor(name);logErr('Web upload failed to publish:',e.message);return out(502,{error:'Could not post your entry. Click Submit Art in Yapper to try again.'});}
  return out(200,{ok:true,title:w.title});
}

// ---------- v1.5: admin panel (/admin) ----------
const ADMIN_PASS=process.env.ADMIN_PASSWORD||'',SESSION_MS=12*3600e3;
const adminOn=()=>ADMIN_PASS.length>=10;
const sha=x=>crypto.createHash('sha256').update(x).digest();
const sign=exp=>crypto.createHmac('sha256',sha('yappin-admin:'+ADMIN_PASS+':'+(TOKEN||''))).update(String(exp)).digest('hex');
const makeSession=()=>{const exp=Date.now()+SESSION_MS;return exp+'.'+sign(exp);};
function validSession(req){const m=String(req.headers.cookie||'').match(/(?:^|;\s*)yappin_admin=(\d+)\.([a-f0-9]{64})/);if(!m||!adminOn()||Number(m[1])<Date.now())return false;const a=Buffer.from(m[2]),b=Buffer.from(sign(m[1]));return a.length===b.length&&crypto.timingSafeEqual(a,b);}
const loginFails=new Map(),clientIp=req=>String(req.headers['x-forwarded-for']||req.socket.remoteAddress||'').split(',')[0].trim();
const tooMany=ip=>{const f=loginFails.get(ip);return !!f&&f.n>=5&&Date.now()-f.t<900000;};
function noteFail(ip){const f=loginFails.get(ip);if(!f||Date.now()-f.t>=900000)loginFails.set(ip,{n:1,t:Date.now()});else{f.n++;f.t=Date.now();}}
function readJson(req){return new Promise((ok,no)=>{let b='';req.on('data',c=>{b+=c;if(b.length>20000){no(new Error('Body too large'));req.destroy();}});req.on('end',()=>{try{ok(b?JSON.parse(b):{});}catch{no(new Error('Invalid JSON'));}});req.on('error',no);});}
async function adminRoute(req,res,url){
  const out=(code,o,extra={})=>{res.writeHead(code,{'Content-Type':'application/json','Cache-Control':'no-store',...extra});res.end(JSON.stringify(o));};
  const POST=req.method==='POST',GET=req.method==='GET';
  if(GET&&(url==='/admin'||url==='/admin/')){return fs.readFile(path.join(HERE,'public','admin.html'),(err,buf)=>{if(err){res.writeHead(404,{'Content-Type':'text/plain'});return res.end('public/admin.html is missing.');}res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Frame-Options':'DENY','Referrer-Policy':'no-referrer','X-Robots-Tag':'noindex','Content-Security-Policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src https: http: data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"});res.end(buf);});}
  if(!url.startsWith('/admin/api/'))return out(404,{error:'Not found'});
  const route=url.slice('/admin/api'.length);
  if(POST){const o=req.headers.origin;if(o){let ok=false;try{ok=new URL(o).host===req.headers.host;}catch{}if(!ok)return out(403,{error:'Bad origin.'});}}
  if(route==='/login'&&POST){
    if(!adminOn())return out(503,{error:'Admin panel is off. Set ADMIN_PASSWORD (10+ characters) in Render, then redeploy.'});
    const ip=clientIp(req);if(tooMany(ip))return out(429,{error:'Too many attempts. Try again in 15 minutes.'});
    const b=await readJson(req);
    if(!crypto.timingSafeEqual(sha(String(b.password||'')),sha(ADMIN_PASS))){noteFail(ip);return out(401,{error:'Wrong password.'});}
    loginFails.delete(ip);
    return out(200,{ok:true},{'Set-Cookie':`yappin_admin=${makeSession()}; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=${SESSION_MS/1000}${req.headers['x-forwarded-proto']==='https'?'; Secure':''}`});
  }
  if(route==='/logout'&&POST)return out(200,{ok:true},{'Set-Cookie':'yappin_admin=; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=0'});
  if(!validSession(req))return out(401,{error:'Please log in.'});
  if(route==='/state'&&GET)return out(200,{bot:me?me.username:null,submissionChannelId:data.submissionChannelId,votingChannelId:data.votingChannelId,remoteBackup:remoteOn(),polls:data.polls.map(p=>({id:p.id,title:p.title,description:p.description,status:p.status,endsAt:p.endsAt,voteTotal:Object.keys(p.votes).length,entries:p.nominees.map((n,i)=>({index:i,artist:n.name,title:n.title||'',image:n.image,removed:!!n.removed,votes:n.removed?0:countFor(p,i)}))})).reverse()});
  if(!POST)return out(404,{error:'Not found'});
  const um=route.match(/^\/polls\/(\d+)\/entries\/upload$/);
  if(um){
    const p=getPoll(um[1]);if(!p)return out(404,{error:'Contest not found.'});
    if(p.status!=='open')return out(400,{error:'That contest is closed.'});
    if(activeEntries(p).length>=MAX_ENTRIES_PER_CONTEST)return out(400,{error:'This contest has reached its entry limit.'});
    const artist=hdrText(req,'x-artist',100),title=hdrText(req,'x-title',150),description=hdrText(req,'x-description',1000);
    if(!artist||!title)return out(400,{error:'Artist name and artwork title are required.'});
    if(!(data.votingChannelId||p.channelId))return out(400,{error:'Set the voting channel first (Channels section).'});
    let buf;try{buf=await readRaw(req,MAX_UPLOAD);}catch(e){res.once('finish',()=>req.destroy());return out(413,{error:e.message},{Connection:'close'});}
    const ext=sniffImage(buf);if(!ext)return out(400,{error:'That file is not a PNG, JPG, GIF or WebP image.'});
    const name=await saveUpload(buf,ext);
    const url=publicBase(req)+'/uploads/'+name;
    try{await finishSubmission(p,'admin-panel',{artist,title,description},url);}
    catch(e){const bad=p.nominees.find(x=>x.image===url);if(bad){bad.removed=true;save();}removeUploadFor(name);logErr('Admin upload failed to publish:',e.message);return out(502,{error:'Could not post the entry: '+e.message});}
    return out(200,{ok:true});
  }
  const b=await readJson(req);
  if(route==='/setup'){
    const sub=String(b.submission||'').trim(),vot=String(b.voting||'').trim();
    if(!/^[\w-]{1,64}$/.test(sub)||!/^[\w-]{1,64}$/.test(vot))return out(400,{error:'Enter both channel IDs.'});
    data.submissionChannelId=sub;data.votingChannelId=vot;save();
    if(data.panelChannelId&&data.panelMessageId){try{await delMessage(data.panelChannelId,data.panelMessageId);}catch{}}
    try{const panel=await send(sub,'**🎨 Art Contest Submissions**\nClick **Submit Art** to fill out the entry form. You can paste an image link in the form, or upload your image as your next message in this channel.',[],null,buttonRow('yappin_submit','🎨 Submit Art'));const pm=panel?.message||panel,pid=pm?.id||panel?.id;if(pid){data.panelChannelId=sub;data.panelMessageId=String(pid);save();}}
    catch(e){return out(400,{error:'Saved, but could not post the Submit Art panel: '+e.message});}
    return out(200,{ok:true});
  }
  if(route==='/polls'){
    const title=String(b.title||'').trim().slice(0,200);if(!title)return out(400,{error:'A title is required.'});
    let endsAt=null;const len=String(b.length||'').trim();if(len){const ms=parseDuration(len);if(!ms)return out(400,{error:'Length must look like 30m, 12h, 3d or 2w.'});endsAt=Date.now()+ms;}
    const p={id:data.nextId++,title,description:String(b.description||'').trim().slice(0,1000),status:'open',endsAt,createdBy:'admin-panel',createdAt:Date.now(),channelId:String(data.votingChannelId||''),messageId:null,nominees:[],votes:{}};
    data.polls.push(p);save();
    if(data.votingChannelId){try{const r=await send(data.votingChannelId,'',pollEmbed(p));const m=r?.message||r,id=m?.id||r?.id;if(id)p.messageId=String(id);p.channelId=String(data.votingChannelId);save();}catch(e){logErr('Admin: could not post poll message:',e.message);}}
    return out(200,{ok:true,id:p.id});
  }
  let m=route.match(/^\/polls\/(\d+)\/(end|delete)$/);
  if(m){const p=getPoll(m[1]);if(!p)return out(404,{error:'Contest not found.'});
    if(m[2]==='end'){if(p.status!=='open')return out(400,{error:'That contest is already closed.'});await closePoll(p);return out(200,{ok:true});}
    for(const n of p.nominees){removeUploadFor(n.image);if(n.postMessageId&&!n.removed){try{await delMessage(n.postChannelId,n.postMessageId);}catch{}}}
    if(p.messageId&&p.channelId){try{await delMessage(p.channelId,p.messageId);}catch{}}
    data.polls=data.polls.filter(x=>x!==p);save();return out(200,{ok:true});}
  m=route.match(/^\/polls\/(\d+)\/entries\/(\d+)\/remove$/);
  if(m){const p=getPoll(m[1]);if(!p)return out(404,{error:'Contest not found.'});const idx=Number(m[2]),n=p.nominees[idx];if(!n||n.removed)return out(404,{error:'Entry not found.'});
    n.removed=true;removeUploadFor(n.image);for(const k of Object.keys(p.votes))if(p.votes[k]===idx)delete p.votes[k];save();
    if(n.postMessageId){try{await delMessage(n.postChannelId,n.postMessageId);}catch(e){logErr('Admin: could not delete entry post:',e.message);}}
    await refreshPollPost(p);return out(200,{ok:true});}
  return out(404,{error:'Not found'});
}
// Lightweight web dashboard/health server so Yappin can run as a Render Web Service.
function startWebsite(){
  const port=Number(process.env.PORT||3000);
  const SITE=path.join(HERE,'public','index.html');
  const server=http.createServer((req,res)=>{
    const url=String(req.url||'/').split('?')[0];
    const json=o=>{res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(o));};
    if(url==='/health')return json({ok:true,bot:'Yappin'});
    if(url==='/api/status'){const votes=data.polls.reduce((a,p)=>a+Object.keys(p.votes).length,0);return json({name:'Yappin',status:me?'online':'starting',uptimeSeconds:Math.round(process.uptime()),polls:data.polls.length,openPolls:data.polls.filter(p=>p.status==='open').length,totalEntries:data.polls.reduce((a,p)=>a+activeEntries(p).length,0),totalVotes:votes,submissionChannelConfigured:!!data.submissionChannelId,votingChannelConfigured:!!data.votingChannelId,remoteBackup:remoteOn()});}
    if(url.startsWith('/uploads/')){serveUpload(url.slice(9),res).catch(()=>{if(!res.headersSent)res.writeHead(500);res.end();});return;}
    if(url==='/submit'||url.startsWith('/submit/')){submitRoute(req,res,url).catch(e=>{logErr('Submit error:',e.message);if(!res.headersSent)res.writeHead(500,{'Content-Type':'application/json'});res.end(JSON.stringify({error:'Something went wrong.'}));});return;}
    if(url==='/admin'||url.startsWith('/admin/')){adminRoute(req,res,url).catch(e=>{logErr('Admin error:',e.message);if(!res.headersSent)res.writeHead(500,{'Content-Type':'application/json'});res.end(JSON.stringify({error:e.message}));});return;}
    if(url!=='/'&&url!=='/index.html'){res.writeHead(404,{'Content-Type':'text/plain'});return res.end('Not found');}
    fs.readFile(SITE,(err,buf)=>{if(err){res.writeHead(200,{'Content-Type':'text/plain'});return res.end('Yappin is running. (public/index.html is missing.)');}res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'public, max-age=300'});res.end(buf);});
  });
  server.listen(port,'0.0.0.0',()=>log(`Website listening on port ${port}`));

  // Render free web services sleep after ~15 min without inbound HTTP traffic. Ping our own public URL so that doesn't happen.
  const self=(process.env.KEEPALIVE_URL||process.env.RENDER_EXTERNAL_URL||'').replace(/\/+$/,'');
  if(self&&process.env.KEEPALIVE!=='0'){setInterval(()=>{fetch(self+'/health',{signal:AbortSignal.timeout(20000)}).catch(e=>logErr('Keep-alive ping failed:',e.message));},9*60*1000);log('Keep-alive pings enabled for',self);}
}
function escapeHtml(x){return String(x).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}

let me=null;
async function main(){
  startWebsite();await restoreRemote();if(!TOKEN){console.error('Set TOKEN in environment or .env file.');process.exit(1);}try{me=await api('GET','/me');}catch(e){if(!EXPLICIT_URL&&e.status!==401){const alt=API_HOSTS[1];log(`${BASE_URL} failed (${e.message}); trying ${alt}`);BASE_URL=alt;try{me=await api('GET','/me');}catch(e2){console.error('Login/API error:',e2.message);process.exit(1);}}else{console.error('Login/API error:',e.message);process.exit(1);}}log(`Logged in as ${me.username} (id ${me.id})`);try{await api('PUT','/commands',{commands:[{name:'vote',description:'Yappin voting help'}]});}catch(e){logErr('Command registration failed (prefix commands still work):',e.message);}const init=await api('GET','/events?after=0&wait=0');let last=Number(init.last??0)||0;log('Yappin ready.');checkDeadlines();setInterval(checkDeadlines,30000);let fails=0;while(true){let out;try{out=await api('GET',`/events?after=${last}&wait=25`);fails=0;}catch(e){if(e.status===401){console.error('Token rejected.');process.exit(1);}fails++;const wait=Math.min(30,2**fails);log(`API error ${e.message}; retry in ${wait}s`);await sleep(wait*1000);continue;}for(const ev of out.events||[]){if(ev.id<=last)continue;last=ev.id;dispatch(ev);}}}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){process.on('unhandledRejection',e=>logErr('Unhandled rejection:',e));const bye=()=>{log('Shutting down');flushRemote().catch(()=>{}).finally(()=>process.exit(0));setTimeout(()=>process.exit(0),8000).unref();};process.on('SIGINT',bye);process.on('SIGTERM',bye);main();}
