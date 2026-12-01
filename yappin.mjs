#!/usr/bin/env node
/**
 * Yappin — art voting bot for Yapper (Node.js 18+)
 * API/event loop patterned after the user's ModBot.
 *
 * Commands:
 *   !vote help
 *   !vote create <title> | [description]
 *   !vote add <poll-id> <nominee name> | <image URL>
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
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const PREFIX = process.env.PREFIX || '!';
const BASE_URL = process.env.YAPPER_API_URL ?? 'https://www.yapper.website/api/bot/v1';
function loadEnv(file) { try { const t=fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''); for(const line of t.split(/\r?\n/)){const m=line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);if(m&&!(m[1] in process.env))process.env[m[1]]=m[2].replace(/^(['"])(.*)\1$/,'$2');}}catch{} }
loadEnv(path.join(HERE,'.env')); loadEnv(path.join(process.cwd(),'.env'));
const TOKEN=process.env.TOKEN;
const DATA_FILE=process.env.YAPPIN_DATA||path.join(HERE,'yappin_data.json');
const stamp=()=>new Date().toTimeString().slice(0,8), log=(...a)=>console.log(stamp(),...a), logErr=(...a)=>console.error(stamp(),'ERROR',...a), sleep=ms=>new Promise(r=>setTimeout(r,ms));
let data={polls:[],nextId:1};
try{data=JSON.parse(fs.readFileSync(DATA_FILE,'utf8'));data.polls??=[];data.nextId??=1;}catch(e){if(e.code!=='ENOENT')logErr('Data file read error:',e.message);}
function save(){const tmp=DATA_FILE+'.tmp';fs.writeFileSync(tmp,JSON.stringify(data,null,2));fs.renameSync(tmp,DATA_FILE);}
class ApiError extends Error{constructor(method,p,status,message){super(`${method} ${p} failed (${status}): ${message}`);this.status=status;}}
async function api(method,p,body,tries=3){const res=await fetch(BASE_URL+p,{method,headers:{Authorization:`Bot ${TOKEN}`,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(40000)});const raw=await res.text();let json=null;if(raw){try{json=JSON.parse(raw);}catch{}}if(!res.ok){const retry=Number(res.headers.get('Retry-After')||0);if((res.status===429||(res.status===503&&json&&'retry_after'in json))&&retry>0&&retry<=60&&tries>1){await sleep(retry*1000);return api(method,p,body,tries-1);}throw new ApiError(method,p,res.status,json?.error||res.statusText);}return json;}
const send=(cid,content='',embeds=[],replyTo=null)=>api('POST',`/channels/${cid}/messages`,{content,embeds,components:[],reply_to:replyTo});
const delMessage=(cid,mid)=>api('DELETE',`/channels/${cid}/messages/${mid}`);
const cache={channels:new Map(),servers:new Map(),members:new Map()};
async function getChannel(id){id=String(id);if(cache.channels.has(id))return cache.channels.get(id);const c=(await api('GET',`/channels/${id}`)).channel;cache.channels.set(id,c);return c;}
async function getGuild(id,fresh=false){id=String(id);const cached=cache.servers.get(id);if(cached&&!fresh&&Date.now()-cached.at<60000)return cached;const [s,rr]=await Promise.all([api('GET',`/servers/${id}`),api('GET',`/servers/${id}/roles`)]);const roles=new Map((rr.roles||[]).map(r=>[String(r.id),r]));const g={id,name:s.server.name,ownerId:String(s.server.owner_id),roles,at:Date.now()};cache.servers.set(id,g);return g;}
async function getMember(g,id,fresh=false){id=String(id);const key=`${g.id}:${id}`,old=cache.members.get(key);if(old&&!fresh&&Date.now()-old.at<300000)return old.member;const d=(await api('GET',`/servers/${g.id}/members/${id}`)).member;const m={id,name:d.username,displayName:d.nickname||d.display_name||d.username,roleIds:(d.roles||[]).map(String)};cache.members.set(key,{member:m,at:Date.now()});return m;}
const isOwner=(m,g)=>g.ownerId===m.id;
const hasPerm=(m,g,p)=>m.roleIds.some(id=>{const r=g.roles.get(id);return r&&(r[p]===true||r.perms?.[p]===true);});
const canManage=(m,g)=>isOwner(m,g)||hasPerm(m,g,'manage_server');
async function guard(ctx){try{ctx.guild=await getGuild(ctx.guild.id,true);ctx.author=await getMember(ctx.guild,ctx.author.id,true);}catch(e){logErr('Permission refresh failed:',e.message);}if(!canManage(ctx.author,ctx.guild)){await ctx.reply('You need server-management permissions to do that.');return false;}return true;}
function splitPipe(s){return s.split('|').map(x=>x.trim());}
function validImageUrl(s){try{const u=new URL(s);return ['http:','https:'].includes(u.protocol);}catch{return false;}}
function getPoll(id){return data.polls.find(p=>String(p.id)===String(id));}
function openPoll(id){const p=getPoll(id);return p&&p.status==='open'?p:null;}
function pollEmbed(p){const rows=p.nominees.map((n,i)=>`${i+1}. **${n.name}** — ${Object.values(p.votes).filter(v=>v===i).length} vote(s)`).join('\n')||'No nominees yet. Add nominees with `!vote add <id> name | image URL`.';return [{title:`🗳️ ${p.title}`,description:(p.description||'Vote for your favorite!')+'\n\n'+rows, color:0xD97706,footer:{text:`Poll #${p.id} • ${p.status==='open'?'Voting OPEN':'Voting CLOSED'}`}}];}
async function refreshPollPost(p){if(!p.channelId||!p.messageId)return;try{await api('PATCH',`/channels/${p.channelId}/messages/${p.messageId}`,{content:'',embeds:pollEmbed(p),components:[]});}catch(e){logErr('Could not update poll message (PATCH endpoint may not be supported):',e.message);}}
async function postPoll(ctx,p){const result=await send(ctx.channelId,'',pollEmbed(p));const msg=result?.message||result;const id=msg?.id||result?.id;if(id)p.messageId=String(id);p.channelId=String(ctx.channelId);save();}
async function showResults(ctx,p){const counts=p.nominees.map((n,i)=>({n,i,count:Object.values(p.votes).filter(v=>v===i).length})).sort((a,b)=>b.count-a.count);if(!counts.length)return ctx.reply('This poll has no nominees yet.');await ctx.reply(`**Results for ${p.title} (Poll #${p.id})**\n`+counts.map((x,i)=>`${i+1}. ${x.n.name}: **${x.count}** vote(s)`).join('\n'));}
async function runVote(ctx,rest){const [sub,...parts]=rest.trim().split(/\s+/);const arg=parts.join(' ');if(!sub||sub==='help')return ctx.reply('**Yappin voting commands**\n`!vote create <title> | [description]` (admin)\n`!vote add <poll-id> <nominee name> | <image URL>` (admin)\n`!vote cast <poll-id> <nominee number>`\n`!vote list [poll-id]`\n`!vote results <poll-id>` (admin)\n`!vote end <poll-id>` (admin)\n`!vote delete <poll-id>` (admin)');
if(sub==='create'){if(!(await guard(ctx)))return;const [title,description='']=splitPipe(arg);if(!title)return ctx.reply('Usage: `!vote create Title | optional description`');const p={id:data.nextId++,title:title.slice(0,200),description:description.slice(0,1000),status:'open',createdBy:ctx.author.id,createdAt:Date.now(),channelId:String(ctx.channelId),messageId:null,nominees:[],votes:{}};data.polls.push(p);save();await postPoll(ctx,p);return ctx.reply(`Created poll **#${p.id}**: ${p.title}. Add nominees with \`!vote add ${p.id} Name | image URL\`.`);}
if(sub==='add'){if(!(await guard(ctx)))return;const m=arg.match(/^(\d+)\s+(.+)$/);if(!m)return ctx.reply('Usage: `!vote add <poll-id> <nominee name> | <image URL>`');const p=openPoll(m[1]);if(!p)return ctx.reply('That poll was not found or is closed.');const [name,image]=splitPipe(m[2]);if(!name||!image||!validImageUrl(image))return ctx.reply('Provide a nominee name and valid image URL: `!vote add 1 Artist Name | https://...`');if(p.nominees.length>=25)return ctx.reply('This poll already has 25 nominees (the limit).');p.nominees.push({name:name.slice(0,100),image});save();await refreshPollPost(p);await send(ctx.channelId,`Added **${name}** to poll #${p.id}.`,[{title:name,description:`Nominee #${p.nominees.length} for **${p.title}**`,image:{url:image},color:0xD97706}]);return ctx.reply(`Nominee #${p.nominees.length} added to poll #${p.id}.`);}
if(sub==='cast'){const m=arg.match(/^(\d+)\s+(\d+)$/);if(!m)return ctx.reply('Usage: `!vote cast <poll-id> <nominee number>`');const p=openPoll(m[1]);if(!p)return ctx.reply('That poll is not open.');if(!p.nominees.length)return ctx.reply('There are no nominees yet.');const index=Number(m[2])-1;if(index<0||index>=p.nominees.length)return ctx.reply(`Choose a nominee number from 1 to ${p.nominees.length}.`);if(p.votes[ctx.author.id]!==undefined)return ctx.reply('You have already voted in this poll. Votes cannot be changed.');p.votes[ctx.author.id]=index;save();await refreshPollPost(p);return ctx.reply(`Your vote for **${p.nominees[index].name}** in poll #${p.id} has been recorded!`);}
if(sub==='list'){const id=parts[0];const polls=id?[getPoll(id)].filter(Boolean):data.polls;return ctx.reply(polls.length?polls.map(p=>`**#${p.id} ${p.title}** — ${p.status} — ${p.nominees.length} nominee(s)`).join('\n'):'No polls found.');}
if(sub==='results'){const p=getPoll(parts[0]);if(!p)return ctx.reply('Poll not found.');if(p.status==='open'&&!(await guard(ctx)))return;return showResults(ctx,p);}
if(sub==='end'){if(!(await guard(ctx)))return;const p=getPoll(parts[0]);if(!p)return ctx.reply('Poll not found.');if(p.status!=='open')return ctx.reply('That poll is already closed.');p.status='closed';p.closedAt=Date.now();save();await refreshPollPost(p);await showResults(ctx,p);const counts=p.nominees.map((n,i)=>({n,i,count:Object.values(p.votes).filter(v=>v===i).length})).sort((a,b)=>b.count-a.count);if(counts[0])await send(ctx.channelId,`🏆 **Winner of ${p.title}: ${counts[0].n.name}** with ${counts[0].count} vote(s)!`,[{title:'🏆 Voting has ended!',description:`**${counts[0].n.name}** won **${p.title}**!`,image:{url:counts[0].n.image},color:0xD97706}]);return;}
if(sub==='delete'){if(!(await guard(ctx)))return;const id=parts[0];const p=getPoll(id);if(!p)return ctx.reply('Poll not found.');data.polls=data.polls.filter(x=>x!==p);save();return ctx.reply(`Deleted poll #${id}.`);}
return ctx.reply('Unknown vote command. Use `!vote help`.');}
async function handleMessage(ev){const d=ev.data;if(ev.author_bot||String(d.author_id)===String(me.id))return;const channel=await getChannel(d.channel_id);if(!channel.server_id)return;const guild=await getGuild(channel.server_id);const author=await getMember(guild,d.author_id);const ctx={guild,author,channelId:String(d.channel_id),messageId:String(d.id),content:d.content||'',reply:text=>send(d.channel_id,text,[],d.id),del:()=>delMessage(d.channel_id,d.id)};if(!ctx.content.startsWith(PREFIX))return;const [cmd,...rest]=ctx.content.slice(PREFIX.length).trim().split(/\s+/);if(cmd?.toLowerCase()!=='vote')return;try{await runVote(ctx,rest.join(' '));}catch(e){logErr('Vote command error:',e);await ctx.reply(`Something went wrong: ${e.message}`);}}
function dispatch(ev){if(ev.type!=='message')return;handleMessage(ev).catch(e=>logErr('Unhandled message error:',e));}
let me=null;
async function main(){if(!TOKEN){console.error('Set TOKEN in environment or .env file.');process.exit(1);}try{me=await api('GET','/me');}catch(e){console.error('Login/API error:',e.message);process.exit(1);}log(`Logged in as ${me.username} (id ${me.id})`);try{await api('PUT','/commands',{commands:[{name:'vote',description:'Yappin voting help'}]});}catch(e){logErr('Command registration failed (prefix commands still work):',e.message);}const init=await api('GET','/events?after=0&wait=0');let last=init.last;log('Yappin ready.');let fails=0;while(true){let out;try{out=await api('GET',`/events?after=${last}&wait=25`);fails=0;}catch(e){if(e.status===401){console.error('Token rejected.');process.exit(1);}fails++;const wait=Math.min(30,2**fails);log(`API error ${e.message}; retry in ${wait}s`);await sleep(wait*1000);continue;}for(const ev of out.events||[]){if(ev.id<=last)continue;last=ev.id;dispatch(ev);}}}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){process.on('unhandledRejection',e=>logErr('Unhandled rejection:',e));process.on('SIGINT',()=>{log('Shutting down');process.exit(0);});main();}
