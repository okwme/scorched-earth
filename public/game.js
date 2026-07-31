/* SCORCHED — a browser artillery duel inspired by Scorched Earth (1991).
   Single-file client: terrain, physics, rendering, input, AI, and netcode.
   Multiplayer model: the acting player is authoritative for its shot and
   broadcasts a full snapshot each turn, so no cross-client desync is possible.
   The fly.io relay only orchestrates rooms, turn order and wind. */
(() => {
"use strict";

// ---------- constants ----------
const W = 1280, H = 720;
const GRAV = 0.30;
const POWER_SCALE = 0.19;
const WIND_SCALE = 0.00055;
const TANK_R = 11;
const SUBSTEPS = 2;
const COLORS = ["#4da3ff","#ff5d5d","#5be08a","#ffcf4d","#c98bff","#ff9d4d","#4de0d0","#ff7bd0"];

// economy + movement tuning
const START_CASH   = 2500;   // seed cash each new match (round 1)
const CASH_PER_DMG = 8;      // $ earned per point of damage dealt to enemies
const KILL_BONUS   = 500;    // $ per enemy destroyed
const FUEL_MAX     = 180;    // fuel refilled at the start of every round
const DRIVE_STEP   = 6;      // px moved per drive tick (costs 1 fuel/px)

// "Classic specials" arsenal. `kind` selects the detonation behaviour.
const WEAPONS = [
  { id:"baby",        name:"Baby Missile", price:0,    pack:0, radius:24, dmg:34,  kind:"normal" },
  { id:"missile",     name:"Missile",      price:200,  pack:5, radius:40, dmg:55,  kind:"normal" },
  { id:"babynuke",    name:"Baby Nuke",    price:1500, pack:3, radius:58, dmg:80,  kind:"normal" },
  { id:"nuke",        name:"Nuke",         price:5000, pack:1, radius:82, dmg:105, kind:"normal" },
  { id:"mirv",        name:"MIRV",         price:4000, pack:2, radius:34, dmg:48,  kind:"mirv",    mirv:4 },
  { id:"funky",       name:"Funky Bomb",   price:3000, pack:2, radius:26, dmg:30,  kind:"cluster", cluster:6 },
  { id:"roller",      name:"Roller",       price:2000, pack:3, radius:42, dmg:55,  kind:"roller",  maxRoll:300 },
  { id:"heavyroller", name:"Heavy Roller", price:6000, pack:1, radius:64, dmg:82,  kind:"roller",  maxRoll:340 },
  { id:"napalm",      name:"Napalm",       price:5000, pack:2, radius:30, dmg:20,  kind:"napalm",  burn:16 },
  { id:"digger",      name:"Sandhog",      price:2500, pack:3, radius:22, dmg:24,  kind:"digger",  depth:210 },
  { id:"dirt",        name:"Dirt Clod",    price:1000, pack:3, radius:55, dmg:0,   kind:"dirt",    height:64 },
];
const weaponById = (id) => WEAPONS.find(w => w.id === id) || WEAPONS[0];
const buyableWeapons = () => WEAPONS.filter(w => w.price > 0);

// ---------- deterministic RNG ----------
function mulberry32(a){return function(){a|=0;a=a+0x6D2B79F5|0;let t=Math.imul(a^a>>>15,1|a);t=t+Math.imul(t^t>>>7,61|t)^t;return((t^t>>>14)>>>0)/4294967296;};}
function hashSeed(str){let h=2166136261;for(let i=0;i<str.length;i++){h^=str.charCodeAt(i);h=Math.imul(h,16777619);}return h>>>0;}

// ---------- canvas ----------
const canvas = document.getElementById("game");
const ctx = canvas.getContext("2d");
let view = { scale:1, ox:0, oy:0, dpr:1 };
function resize(){
  const dpr = Math.min(window.devicePixelRatio||1, 2);
  const cw = window.innerWidth, ch = window.innerHeight;
  canvas.width = Math.floor(cw*dpr); canvas.height = Math.floor(ch*dpr);
  canvas.style.width = cw+"px"; canvas.style.height = ch+"px";
  const scale = Math.min(cw/W, ch/H);
  view = { scale, ox:(cw-W*scale)/2, oy:(ch-H*scale)/2, dpr };
}
window.addEventListener("resize", resize); resize();
function toWorld(clientX, clientY){
  const r = canvas.getBoundingClientRect();
  return { x:(clientX-r.left-view.ox)/view.scale, y:(clientY-r.top-view.oy)/view.scale };
}

// ---------- game state ----------
const G = {
  mode:"menu",       // menu | playing
  online:false,
  ground:new Float32Array(W),
  tanks:[],
  turn:0,            // index into tanks (turn order == tank order)
  wind:0,
  seed:0,
  phase:"aim",       // aim | flying | settle | over
  proj:null,         // {x,y,vx,vy,trail,weapon,ownerColor}
  pending:[],        // queued cluster / MIRV projectiles
  explosions:[],
  particles:[],
  fires:[],          // napalm burning cells {x,y,life,burn}
  myId:null,         // online: my player id
  winner:null,
  animMsgT:0,
  // economy + match state
  wallets:{},        // persistent per-player: id -> {cash, inv:{weaponId:count}}
  round:1,
  roundsTotal:1,
  wins:{},           // id -> rounds won (server-authoritative online)
  shotDamage:0,      // damage the acting tank dealt to enemies this shot
  shotKills:0,       // enemies the acting tank destroyed this shot
};
function ensureWallet(id){ if(!G.wallets[id]) G.wallets[id]={cash:START_CASH, inv:{}}; return G.wallets[id]; }
function myTank(){ return G.tanks.find(t=>t.id===G.myId); }

// ---------- terrain ----------
function genTerrain(seed){
  const rnd = mulberry32(seed);
  // layered sine hills + jitter, then smooth
  const layers = [];
  const nL = 5;
  for(let i=0;i<nL;i++){
    layers.push({ amp:(H*0.13)/(i*0.7+1), freq:(0.4+i*0.9)*(1/W)*Math.PI*2, phase:rnd()*Math.PI*2 });
  }
  const base = H*0.62 + (rnd()-0.5)*H*0.12;
  const g = G.ground;
  for(let x=0;x<W;x++){
    let y = base;
    for(const l of layers) y += Math.sin(x*l.freq + l.phase)*l.amp;
    g[x] = y;
  }
  // smoothing pass
  for(let k=0;k<2;k++){
    let prev=g[0];
    for(let x=1;x<W-1;x++){ const cur=g[x]; g[x]=(prev+cur*2+g[x+1])/4; prev=cur; }
  }
  for(let x=0;x<W;x++) g[x]=clamp(g[x], H*0.28, H-24);
}
const clamp=(v,a,b)=>v<a?a:v>b?b:v;

// ---------- tank placement (deterministic from seed) ----------
function placeTanks(players, seed){
  const rnd = mulberry32(seed ^ 0x9e3779b9);
  const n = players.length;
  G.tanks = players.map((p,i)=>{
    const slotW = W/(n+1);
    const jitter = (rnd()-0.5)*slotW*0.5;
    let x = clamp(Math.round(slotW*(i+1)+jitter), 40, W-40);
    return {
      id:p.id, name:p.name, color:p.color, ai:!!p.ai, skill:p.skill,
      x, y:G.ground[x], angle:x<W/2?55:125, power:58,
      weapon:"baby", health:100, alive:true,
      fuel:FUEL_MAX, wallet:ensureWallet(p.id),
    };
  });
  // ensure tanks not overlapping too closely — flatten a small pad under each
  for(const t of G.tanks){ flattenUnder(t.x, 14); t.y=G.ground[t.x]; }
}
function flattenUnder(cx, half){
  const h = G.ground[clamp(cx,0,W-1)];
  for(let x=cx-half;x<=cx+half;x++){ const xi=clamp(x,0,W-1); G.ground[xi]=Math.max(G.ground[xi],h-1); if(G.ground[xi]<h) G.ground[xi]=h; }
}

// ---------- physics ----------
function fireProjectile(tank, weapon, wind){
  const th = tank.angle*Math.PI/180;
  const speed = tank.power*POWER_SCALE;
  const bx = tank.x + Math.cos(th)*18;
  const by = tank.y-9 - Math.sin(th)*18;
  return {
    x:bx, y:by, vx:Math.cos(th)*speed, vy:-Math.sin(th)*speed,
    trail:[], weapon, wind, ownerColor:tank.color, ownerId:tank.id, alive:true,
  };
}
function stepProjectile(p){
  for(let s=0;s<SUBSTEPS;s++){
    p.vy += GRAV; p.vx += p.wind*WIND_SCALE;
    p.x += p.vx; p.y += p.vy;
    p.trail.push(p.x,p.y); if(p.trail.length>120) p.trail.splice(0,2);
    // out of bounds sideways or below floor => miss / detonate on floor
    if(p.x<0||p.x>=W){ p.alive=false; return {miss:true}; }
    if(p.y>=H){ return {hit:{x:clamp(p.x,0,W-1),y:H}}; }
    // terrain collision
    const gx = clamp(Math.round(p.x),0,W-1);
    if(p.y>=G.ground[gx]) return {hit:{x:p.x,y:G.ground[gx]}};
    // direct tank hit
    for(const t of G.tanks){ if(!t.alive) continue; const dx=t.x-p.x, dy=(t.y-8)-p.y; if(dx*dx+dy*dy < (TANK_R+3)*(TANK_R+3)) return {hit:{x:p.x,y:p.y}}; }
  }
  return {};
}

// damage a tank; tally damage/kills the ACTING tank inflicts on enemies (for cash)
function applyDamage(t, dmg){
  if(dmg<=0 || !t || !t.alive) return;
  t.health-=dmg;
  const actor=currentTank();
  if(actor && t.id!==actor.id) G.shotDamage+=dmg;
}
function settleTanks(){
  for(const t of G.tanks){
    if(!t.alive) continue;
    const g=G.ground[clamp(Math.round(t.x),0,W-1)];
    if(g>t.y+1){ const drop=g-t.y; t.y=g; if(drop>10) applyDamage(t, Math.min(drop*0.18,35)); }
  }
}
function applyDeaths(){
  const actor=currentTank();
  for(const t of G.tanks){ if(t.alive && t.health<=0){ t.health=0; t.alive=false; if(actor && t.id!==actor.id) G.shotKills++; bigBoom(t.x,t.y); } }
}

// dispatch a landed shell to the behaviour for its weapon kind
function detonateByKind(x, y, weapon){
  switch(weapon.kind){
    case "cluster": detonate(x,y,weapon); spawnBomblets(x,y,weapon); break;
    case "napalm":  detonate(x,y,weapon); spawnNapalm(x,y,weapon); break;
    case "digger":  digTunnel(x,y,weapon); break;
    case "dirt":    moundDirt(x,y,weapon); break;
    default:        detonate(x,y,weapon); // normal + resolved MIRV/roller warheads
  }
}

// standard circular blast: carve a crater + radial damage
function detonate(cx, cy, weapon){
  const R = weapon.radius;
  G.explosions.push({ x:cx, y:cy, r:0, max:R, t:0, color:"#ffdca0" });
  spawnParticles(cx, cy, R);
  const x0=Math.max(0,Math.floor(cx-R)), x1=Math.min(W-1,Math.ceil(cx+R));
  for(let x=x0;x<=x1;x++){
    const dx=x-cx; const under=R*R-dx*dx; if(under<=0) continue;
    const h=Math.sqrt(under); const top=cy-h, bot=cy+h;
    if(top<=G.ground[x] && bot>G.ground[x]) G.ground[x]=Math.min(H, bot);
  }
  for(const t of G.tanks){
    if(!t.alive) continue;
    const dx=t.x-cx, dy=(t.y-8)-cy; const d=Math.sqrt(dx*dx+dy*dy);
    if(d < R+TANK_R) applyDamage(t, weapon.dmg*(1-d/(R+TANK_R)));
  }
  settleTanks(); applyDeaths();
}

// Funky Bomb: scatter bomblets that fly up then rain down as small blasts
function spawnBomblets(cx, cy, weapon){
  const n=weapon.cluster||6;
  for(let i=0;i<n;i++){
    const a=(-Math.PI/2)+(Math.random()-0.5)*1.9, sp=2+Math.random()*3.2;
    G.pending.push({
      x:cx, y:cy-6, vx:Math.cos(a)*sp, vy:Math.sin(a)*sp-2, trail:[],
      weapon:{...weapon, kind:"normal", radius:20, dmg:24, _col:weapon._col},
      wind:G.wind, ownerColor:weapon._col||"#ff9d4d", ownerId:weapon._owner, alive:true,
    });
  }
}

// Napalm: a burning pool that flows downhill and scorches nearby tanks over time
function spawnNapalm(cx, cy, weapon){
  const spread=weapon.radius;
  for(let dx=-spread;dx<=spread;dx+=3){
    const fx=clamp(Math.round(cx+dx),0,W-1);
    G.fires.push({ x:fx, y:G.ground[fx], life:1, burn:weapon.burn||16 });
  }
}

// Sandhog: bore a narrow vertical shaft straight down through the terrain
function digTunnel(cx, cy, weapon){
  const R=weapon.radius, depth=weapon.depth||200;
  G.explosions.push({ x:cx, y:cy, r:0, max:R, t:0, color:"#c9a06a" });
  spawnParticles(cx, cy, R);
  const half=Math.round(R*0.5), bottom=Math.min(H, cy+depth);
  for(let x=Math.max(0,cx-half);x<=Math.min(W-1,cx+half);x++){ if(G.ground[x]<bottom) G.ground[x]=bottom; }
  for(const t of G.tanks){ if(t.alive && Math.abs(t.x-cx)<R && Math.abs((t.y-8)-cy)<R+12) applyDamage(t, weapon.dmg); }
  settleTanks(); applyDeaths();
}

// Dirt Clod: deposit a mound of terrain, burying whoever is underneath
function moundDirt(cx, cy, weapon){
  const R=weapon.radius, height=weapon.height||64;
  G.explosions.push({ x:cx, y:cy, r:0, max:R*0.6, t:0, color:"#b98a55" });
  spawnParticles(cx, cy, R*0.5);
  const x0=Math.max(0,Math.floor(cx-R)), x1=Math.min(W-1,Math.ceil(cx+R));
  for(let x=x0;x<=x1;x++){ const dx=(x-cx)/R; const lift=height*(1-dx*dx); if(lift>0) G.ground[x]=clamp(G.ground[x]-lift, H*0.10, H); }
  for(const t of G.tanks){ if(t.alive && Math.abs(t.x-cx)<R) applyDamage(t, weapon.dmg); }
  // lift buried tanks up onto the new surface
  for(const t of G.tanks){ if(t.alive){ const g=G.ground[clamp(Math.round(t.x),0,W-1)]; if(t.y>g) t.y=g; } }
  applyDeaths();
}

function bigBoom(x,y){ G.explosions.push({x,y,r:0,max:70,t:0,color:"#ff8a4a"}); spawnParticles(x,y,70); }

// per-frame update for napalm fires (flow downhill + burn tanks in contact)
function updateFires(dt){
  if(!G.fires.length) return;
  for(const f of G.fires){
    f.life-=dt/1500;
    const xi=clamp(Math.round(f.x),0,W-1);
    const l=G.ground[clamp(xi-2,0,W-1)], r=G.ground[clamp(xi+2,0,W-1)];
    if(r>l && xi<W-2) f.x+=0.6; else if(l>r && xi>1) f.x-=0.6;
    f.y=G.ground[clamp(Math.round(f.x),0,W-1)];
    for(const t of G.tanks){ if(t.alive && Math.abs(t.x-f.x)<TANK_R+2 && Math.abs((t.y-8)-f.y)<TANK_R+8) applyDamage(t, f.burn*dt/1000); }
  }
  G.fires=G.fires.filter(f=>f.life>0);
  applyDeaths();
}

function spawnParticles(x,y,r){
  const n=Math.min(46, 10+Math.floor(r*0.5));
  const rnd=Math.random;
  for(let i=0;i<n;i++){ const a=rnd()*Math.PI*2, sp=rnd()*(2+r*0.05); G.particles.push({x,y,vx:Math.cos(a)*sp,vy:Math.sin(a)*sp-1,life:1,col:rnd()<0.5?"#ffcf4d":"#ff5d5d"}); }
}

// ---------- turn flow ----------
function beginShot(tank){
  // copy the weapon def so MIRV/roller can mutate the shell without touching WEAPONS
  const w={ ...weaponById(tank.weapon), _col:tank.color, _owner:tank.id };
  G.shotDamage=0; G.shotKills=0;
  G.proj=fireProjectile(tank, w, G.wind);
  G.pending=[]; G.phase="flying";
}

function afterShotSettled(){
  // called locally once all projectiles + explosions + fires have finished
  const actor=currentTank();
  const iAmActor = G.online ? isMyTurn() : (actor && actor.id===G.myId);
  // award cash for damage dealt this shot (always to the actor's own wallet;
  // on non-actor clients this touches a remote wallet that's never read)
  if(actor && actor.wallet){
    const earned=Math.round(G.shotDamage*CASH_PER_DMG)+G.shotKills*KILL_BONUS;
    if(earned>0){ actor.wallet.cash+=earned; if(iAmActor) flash(`+$${earned.toLocaleString()}`); }
  }
  const alive=G.tanks.filter(t=>t.alive);
  if(G.online){
    // server decides turn vs round-over vs match-over
    if(isMyTurn()) net.send({type:"shotdone", sync:snapshot(), over:alive.length<=1});
    G.phase="wait";
    return;
  }
  // local (practice) flow
  if(alive.length<=1){ localRoundEnd(alive[0]||null); return; }
  advanceTurnLocal();
}

function advanceTurnLocal(){
  let n=G.tanks.length, i=G.turn;
  for(let k=0;k<n;k++){ i=(i+1)%n; if(G.tanks[i].alive){ G.turn=i; break; } }
  G.wind=Math.round((Math.random()*2-1)*50);
  G.phase="aim"; syncHudFromTank(currentTank());
  maybeAiTurn();
}

function currentTank(){ return G.tanks[G.turn]; }
function isMyTurn(){ return G.online ? (currentTank() && currentTank().id===G.myId) : !currentTank().ai; }

// ---------- snapshot (authoritative sync) ----------
function snapshot(){
  // compress ground to int16 array -> base of numbers; send at half res
  const step=2, gr=[];
  for(let x=0;x<W;x+=step) gr.push(Math.round(G.ground[x]));
  return {
    ground:gr, step,
    tanks:G.tanks.map(t=>({id:t.id,x:t.x,y:t.y,health:Math.round(t.health),alive:t.alive})),
  };
}
function applySnapshot(s){
  if(s.ground){ const step=s.step||2; for(let i=0;i<s.ground.length;i++){ const x0=i*step; for(let x=x0;x<Math.min(W,x0+step);x++) G.ground[x]=s.ground[i]; } }
  if(s.tanks){ for(const st of s.tanks){ const t=G.tanks.find(t=>t.id===st.id); if(t){ t.x=st.x; t.y=st.y; t.health=st.health; t.alive=st.alive; if(!t.alive&&t.health<=0){} } } }
}

// ---------- rendering ----------
let last=performance.now();
function loop(now){
  const dt=Math.min(50, now-last); last=now;
  update(dt);
  render();
  maybeSendAim(now);
  requestAnimationFrame(loop);
}
// stream the active player's barrel angle/power/position to opponents while aiming
let lastAimSent=0, lastAimSig="";
function maybeSendAim(now){
  if(!(G.online && G.mode==="playing" && G.phase==="aim" && isMyTurn())) return;
  const t=currentTank(); if(!t) return;
  const sig=Math.round(t.angle)+"|"+Math.round(t.power)+"|"+Math.round(t.x);
  if(sig===lastAimSig || now-lastAimSent<55) return;   // only on change, ~18Hz cap
  lastAimSent=now; lastAimSig=sig;
  net.send({type:"aim", angle:t.angle, power:t.power, x:t.x});
}
function update(dt){
  // projectile
  if(G.phase==="flying" && G.proj){
    const p=G.proj;
    if(p.rolling){ stepRoller(p); }
    else {
      maybeMirvSplit(p);
      const r=stepProjectile(p);
      if(r.hit) handleImpact(r.hit.x, r.hit.y, p);
      else if(r.miss) nextPendingOrSettle(true);
    }
  }
  // wind visuals
  if(G.mode==="playing"){ windAnimT+=dt; stepWindStreaks(dt); }
  // napalm fires
  updateFires(dt);
  // explosions
  for(const e of G.explosions){ e.t+=dt; e.r=Math.min(e.max, e.r + e.max*dt/140); }
  G.explosions=G.explosions.filter(e=>e.t<360);
  // particles
  for(const p of G.particles){ p.vy+=0.12; p.x+=p.vx; p.y+=p.vy; p.life-=dt/700; }
  G.particles=G.particles.filter(p=>p.life>0);
  // settle -> once all projectiles, explosions and fires have played out
  if(G.phase==="settle" && G.explosions.length===0 && G.fires.length===0){ G.phase="postshot"; afterShotSettled(); }
  if(G.animMsgT>0){ G.animMsgT-=dt; if(G.animMsgT<=0 && G.phase!=="over"){ document.getElementById("msg").classList.remove("show"); } }
}
// MIRV: at the top of its arc, split into warheads that detonate normally
function maybeMirvSplit(p){
  const w=p.weapon;
  if(w.kind!=="mirv" || p.mirvDone || p.vy<0) return;
  p.mirvDone=true;
  const n=w.mirv||4;
  p.weapon={...w, kind:"normal"}; // this shell becomes the centre warhead
  for(let i=0;i<n-1;i++){
    const spread=(i-(n-2)/2)*1.7;
    G.pending.unshift({
      x:p.x, y:p.y, vx:p.vx+spread, vy:Math.max(0.5,p.vy)*0.7, trail:[],
      weapon:{...w, kind:"normal"}, wind:p.wind, ownerColor:p.ownerColor, ownerId:p.ownerId,
      alive:true, mirvDone:true,
    });
  }
}
function handleImpact(x, y, p){
  if(p.weapon.kind==="roller"){ beginRoll(p, x, y); return; }
  p.alive=false;
  detonateByKind(x, y, p.weapon);
  nextPendingOrSettle();
}
// Roller: settle onto the ground and roll toward lower terrain before exploding
function beginRoll(p, x, y){
  p.rolling=true;
  p.x=clamp(x,0,W-1); p.y=G.ground[clamp(Math.round(p.x),0,W-1)];
  const xi=clamp(Math.round(p.x),0,W-1);
  // larger ground value == lower on screen == downhill
  p.rollDir = G.ground[clamp(xi+4,0,W-1)] >= G.ground[clamp(xi-4,0,W-1)] ? 1 : -1;
  p.rollDist=0; p.maxRoll=p.weapon.maxRoll||300;
}
function stepRoller(p){
  for(let k=0;k<3;k++){
    if(p.x<=2||p.x>=W-3){ stopRoll(p); return; }
    const cur=G.ground[clamp(Math.round(p.x),0,W-1)];
    const nx=clamp(Math.round(p.x+p.rollDir),0,W-1);
    const nextG=G.ground[nx];
    if(nextG < cur-1.2){ stopRoll(p); return; } // next cell is uphill -> settled in a valley
    p.x+=p.rollDir; p.y=G.ground[nx]; p.rollDist++;
    p.trail.push(p.x,p.y); if(p.trail.length>120) p.trail.splice(0,2);
    for(const t of G.tanks){ if(t.alive && t.id!==p.ownerId && Math.abs(t.x-p.x)<TANK_R && Math.abs((t.y-8)-p.y)<TANK_R+6){ stopRoll(p); return; } }
    if(p.rollDist>=p.maxRoll){ stopRoll(p); return; }
  }
}
function stopRoll(p){
  p.rolling=false; p.alive=false;
  detonate(p.x, p.y, {...p.weapon, kind:"normal"});
  nextPendingOrSettle();
}
function nextPendingOrSettle(wasMiss){
  if(G.pending && G.pending.length){ G.proj=G.pending.shift(); return; }
  G.proj=null; G.phase="settle";
}

function render(){
  ctx.setTransform(view.dpr,0,0,view.dpr,0,0);
  ctx.clearRect(0,0,canvas.width,canvas.height);
  ctx.save();
  ctx.translate(view.ox, view.oy); ctx.scale(view.scale, view.scale);
  // sky
  const sky=ctx.createLinearGradient(0,0,0,H);
  sky.addColorStop(0,"#0b1224"); sky.addColorStop(0.55,"#132239"); sky.addColorStop(1,"#243a52");
  ctx.fillStyle=sky; ctx.fillRect(0,0,W,H);
  drawStars();
  if(G.mode==="playing"){
    drawWindStreaks();
    drawTerrain();
    drawWindFlag();
    drawAimPreview();
    drawTanks();
    drawProjectile();
    drawExplosions();
    drawFires();
    drawParticles();
  }
  ctx.restore();
}
let starCache=null;
function drawStars(){
  if(!starCache){ const r=mulberry32(12345); starCache=[]; for(let i=0;i<70;i++) starCache.push([r()*W,r()*H*0.5, r()*1.4+0.3, r()*0.6+0.2]); }
  ctx.save(); for(const s of starCache){ ctx.globalAlpha=s[3]; ctx.fillStyle="#cfe0ff"; ctx.fillRect(s[0],s[1],s[2],s[2]); } ctx.restore();
}
// ---- wind visuals: drifting air streaks + a planted pennant ----
let windStreaks=null, windAnimT=0;
function stepWindStreaks(dt){
  if(!windStreaks){ const r=mulberry32(2024); windStreaks=[];
    for(let i=0;i<70;i++) windStreaks.push({x:r()*W, y:r()*H*0.7, z:0.4+r()*0.6, a:0.25+r()*0.55}); }
  const w=G.wind||0, f=dt/16;
  for(const s of windStreaks){
    s.x += w*s.z*0.9*f;            // horizontal drift tracks wind speed & sign
    s.y += s.z*0.12*f;             // slow sink so motion never looks on-rails
    if(s.x>W+40) s.x-=W+80; else if(s.x<-40) s.x+=W+80;
    if(s.y>H*0.72) s.y-=H*0.72;
  }
}
function drawWindStreaks(){
  if(!windStreaks) return;
  const w=G.wind||0, vis=Math.min(1,Math.abs(w)/10), dir=w<0?-1:1;
  if(vis<=0.02) return;            // dead calm -> empty sky
  ctx.save(); ctx.strokeStyle="#bcd2f0"; ctx.lineCap="round";
  for(const s of windStreaks){
    const len=Math.min(38,Math.abs(w)*s.z*0.55)+1.5;  // longer = faster wind
    ctx.globalAlpha=s.a*vis*0.7; ctx.lineWidth=Math.max(1,s.z*1.6);
    ctx.beginPath(); ctx.moveTo(s.x,s.y); ctx.lineTo(s.x-dir*len,s.y); ctx.stroke();
  }
  ctx.restore();
}
// a flagpole planted at the left of the field: limp when calm, streaming when windy
function drawWindFlag(){
  const x0=42, gy=G.ground[x0], topY=gy-58;
  ctx.save();
  ctx.strokeStyle="#8a94a6"; ctx.lineWidth=3; ctx.lineCap="round";
  ctx.beginPath(); ctx.moveTo(x0,gy); ctx.lineTo(x0,topY); ctx.stroke();
  ctx.fillStyle="#cdd9ff"; ctx.beginPath(); ctx.arc(x0,topY,3,0,Math.PI*2); ctx.fill();
  const w=G.wind||0, dir=w<0?-1:1, e=Math.min(1,Math.abs(w)/50);  // 0 limp .. 1 straight out
  const reach=14+e*52, droop=(1-e)*46, N=10;
  const top=[], bot=[];
  for(let i=0;i<=N;i++){ const t=i/N;
    const flutter=Math.sin(windAnimT*0.02+t*7)*(1.5+e*6)*t;
    const sx=x0+dir*t*reach, sy=topY+t*droop+flutter*(0.6+e), hw=(1-t)*5+1.2;
    top.push([sx,sy-hw]); bot.push([sx,sy+hw]);
  }
  ctx.beginPath(); ctx.moveTo(top[0][0],top[0][1]);
  for(let i=1;i<=N;i++) ctx.lineTo(top[i][0],top[i][1]);
  for(let i=N;i>=0;i--) ctx.lineTo(bot[i][0],bot[i][1]);
  ctx.closePath();
  const col=ctx.createLinearGradient(x0,topY,x0+dir*reach,topY);
  col.addColorStop(0,"#ff7a4d"); col.addColorStop(1,"#ffd24d");
  ctx.fillStyle=col; ctx.fill();
  ctx.restore();
}
function drawTerrain(){
  ctx.beginPath(); ctx.moveTo(0,H);
  for(let x=0;x<W;x++) ctx.lineTo(x,G.ground[x]);
  ctx.lineTo(W,H); ctx.closePath();
  const grd=ctx.createLinearGradient(0,H*0.3,0,H);
  grd.addColorStop(0,"#3a2f22"); grd.addColorStop(0.5,"#2a2116"); grd.addColorStop(1,"#16110a");
  ctx.fillStyle=grd; ctx.fill();
  // grassy top line
  ctx.beginPath(); ctx.moveTo(0,G.ground[0]);
  for(let x=1;x<W;x++) ctx.lineTo(x,G.ground[x]);
  ctx.strokeStyle="#6a8f3a"; ctx.lineWidth=2.5; ctx.stroke();
}
function drawTanks(){
  for(const t of G.tanks){
    if(!t.alive){ ctx.save(); ctx.globalAlpha=0.35; ctx.fillStyle="#111"; ctx.beginPath(); ctx.ellipse(t.x,t.y-2,TANK_R,5,0,0,Math.PI*2); ctx.fill(); ctx.restore(); continue; }
    ctx.save(); ctx.translate(t.x, t.y);
    // barrel
    const th=t.angle*Math.PI/180;
    ctx.strokeStyle=t.color; ctx.lineWidth=4; ctx.lineCap="round";
    ctx.beginPath(); ctx.moveTo(0,-8); ctx.lineTo(Math.cos(th)*18, -8-Math.sin(th)*18); ctx.stroke();
    // body
    ctx.fillStyle=t.color; roundRect(-TANK_R,-8,TANK_R*2,8,3); ctx.fill();
    ctx.fillStyle="#0c0f16"; roundRect(-TANK_R+2,-6,TANK_R*2-4,4,2); ctx.fill();
    ctx.fillStyle=t.color; ctx.beginPath(); ctx.arc(0,-8,5,Math.PI,0); ctx.fill();
    // hp bar — below the tank so the barrel & aim tick above stay unobstructed
    ctx.fillStyle="#000a"; ctx.fillRect(-14,7,28,5);
    ctx.fillStyle=t.health>50?"#5be08a":t.health>25?"#ffcf4d":"#ff5d5d";
    ctx.fillRect(-13,8,26*Math.max(0,t.health)/100,3);
    // name — below the hp bar
    if(G.tanks.length<=6){
      ctx.font="10px monospace"; ctx.textAlign="center";
      const tw=ctx.measureText(t.name).width;
      ctx.fillStyle="rgba(8,11,18,.55)"; roundRect(-tw/2-3,15,tw+6,13,3); ctx.fill();
      ctx.fillStyle="#cdd9ff"; ctx.fillText(t.name,0,25);
    }
    ctx.restore();
  }
}
// A short muzzle tick showing only aim direction + power — NOT a landing
// prediction. Range-finding (watch the shell, adjust, walk it in) is the game.
function drawAimPreview(){
  if(G.phase!=="aim") return;
  const t=currentTank(); if(!t||!t.alive) return;
  if(G.online && !isMyTurn()) return;
  const th=t.angle*Math.PI/180;
  const bx=t.x+Math.cos(th)*18, by=t.y-8-Math.sin(th)*18;   // barrel tip
  const len=14+(clamp(t.power,5,100)/100)*52;               // power -> tick length
  const dx=Math.cos(th), dy=-Math.sin(th);                   // aim unit vector (screen space)
  const ex=bx+dx*len, ey=by+dy*len;
  ctx.save();
  ctx.strokeStyle="rgba(255,255,255,.5)"; ctx.lineWidth=2; ctx.lineCap="round"; ctx.setLineDash([3,4]);
  ctx.beginPath(); ctx.moveTo(bx,by); ctx.lineTo(ex,ey); ctx.stroke();
  ctx.setLineDash([]);
  // little arrowhead so the direction reads at a glance
  const px=-dy, py=dx, hx=ex-dx*7, hy=ey-dy*7;
  ctx.fillStyle="rgba(255,255,255,.7)";
  ctx.beginPath(); ctx.moveTo(ex,ey); ctx.lineTo(hx+px*4,hy+py*4); ctx.lineTo(hx-px*4,hy-py*4);
  ctx.closePath(); ctx.fill();
  ctx.restore();
}
function drawProjectile(){
  const p=G.proj; if(!p) return;
  if(p.trail.length>=4){ ctx.beginPath(); ctx.moveTo(p.trail[0],p.trail[1]); for(let i=2;i<p.trail.length;i+=2) ctx.lineTo(p.trail[i],p.trail[i+1]); ctx.strokeStyle="rgba(255,220,150,.5)"; ctx.lineWidth=1.5; ctx.stroke(); }
  ctx.fillStyle="#fff"; ctx.beginPath(); ctx.arc(p.x,p.y,3,0,Math.PI*2); ctx.fill();
  ctx.fillStyle=p.ownerColor; ctx.beginPath(); ctx.arc(p.x,p.y,1.6,0,Math.PI*2); ctx.fill();
}
function drawExplosions(){
  for(const e of G.explosions){ const a=1-e.t/360; ctx.globalAlpha=Math.max(0,a);
    const g=ctx.createRadialGradient(e.x,e.y,0,e.x,e.y,e.r+1);
    g.addColorStop(0,"#fff"); g.addColorStop(0.4,e.color); g.addColorStop(1,"rgba(255,80,40,0)");
    ctx.fillStyle=g; ctx.beginPath(); ctx.arc(e.x,e.y,e.r+1,0,Math.PI*2); ctx.fill(); }
  ctx.globalAlpha=1;
}
function drawParticles(){ for(const p of G.particles){ ctx.globalAlpha=Math.max(0,p.life); ctx.fillStyle=p.col; ctx.fillRect(p.x,p.y,2,2);} ctx.globalAlpha=1; }
function drawFires(){
  for(const f of G.fires){ ctx.globalAlpha=Math.max(0,Math.min(1,f.life));
    const flick=2+Math.random()*4;
    ctx.fillStyle=Math.random()<0.5?"#ffcf4d":"#ff5d2a";
    ctx.fillRect(f.x-2, f.y-flick, 4, flick+2);
  }
  ctx.globalAlpha=1;
}
function roundRect(x,y,w,h,r){ ctx.beginPath(); ctx.moveTo(x+r,y); ctx.arcTo(x+w,y,x+w,y+h,r); ctx.arcTo(x+w,y+h,x,y+h,r); ctx.arcTo(x,y+h,x,y,r); ctx.arcTo(x,y,x+w,y,r); ctx.closePath(); }

// ---------- HUD ----------
const el=(id)=>document.getElementById(id);
// weapon dropdown reflects the current tank's owned arsenal (baby always, ∞)
function rebuildWeaponSelect(t){
  const s=el("weapon"); if(!s) return;
  const inv=(t&&t.wallet&&t.wallet.inv)||{};
  const owned=["baby", ...WEAPONS.filter(w=>w.id!=="baby" && inv[w.id]>0).map(w=>w.id)];
  if(t && !owned.includes(t.weapon)) t.weapon="baby";
  s.innerHTML="";
  for(const id of owned){ const w=weaponById(id); const o=document.createElement("option"); o.value=id;
    o.textContent = id==="baby" ? `${w.name} (∞)` : `${w.name} ×${inv[id]}`; s.appendChild(o); }
  s.value=(t&&t.weapon)||"baby";
}
function buildWeaponSelect(){ rebuildWeaponSelect(currentTank()); }
function syncHudFromTank(t){
  if(!t) return;
  el("angle").value=t.angle; el("angleVal").textContent=Math.round(t.angle)+"°";
  el("power").value=t.power; el("powerVal").textContent=Math.round(t.power);
  rebuildWeaponSelect(t);
  updateHud();
}
function updateHud(){
  const t=currentTank();
  el("windArrow").textContent=G.wind>=0?"→":"←";
  el("windVal").textContent=Math.abs(Math.round(G.wind));
  const myTurn=isMyTurn() && G.phase==="aim";
  el("turnLabel").textContent = t ? (myTurn?"YOUR TURN":`${t.name}'s turn`) : "—";
  el("turnLabel").style.color = myTurn?"var(--accent)":"var(--ink)";
  el("fireBtn").disabled=!myTurn;
  const dis=!myTurn;
  ["angle","power","weapon"].forEach(id=>el(id).disabled=dis);
  document.querySelectorAll(".mini").forEach(b=>b.disabled=dis);
  // round + cash (always show my own wallet) + fuel (the tank I'm controlling)
  const mine=myTank();
  if(el("roundVal")) el("roundVal").textContent=`${G.round}/${G.roundsTotal}`;
  if(el("cashVal")) el("cashVal").textContent="$"+((mine&&mine.wallet?mine.wallet.cash:0)).toLocaleString();
  const ctrl = myTurn ? t : mine;
  const fuel = ctrl ? Math.max(0,Math.round(ctrl.fuel)) : 0;
  if(el("fuelVal")) el("fuelVal").textContent=fuel;
  if(el("fuelFill")) el("fuelFill").style.width=(100*fuel/FUEL_MAX)+"%";
  const canDrive=myTurn && ctrl && ctrl.fuel>0;
  document.querySelectorAll(".drive").forEach(b=>b.disabled=!canDrive);
  // player cards
  const box=el("players"); box.innerHTML="";
  G.tanks.forEach((t,i)=>{
    const d=document.createElement("div"); d.className="pcard"+(t.alive?"":" dead")+(i===G.turn?" active":"");
    d.innerHTML=`<span class="dot" style="background:${t.color}"></span><span>${t.name}</span><span class="hpbar"><i style="width:${Math.max(0,t.health)}%"></i></span>`;
    box.appendChild(d);
  });
}
function flash(text, keep){
  const m=el("msg"); m.textContent=text; m.classList.add("show"); G.animMsgT=keep?999999:1500;
}
function showWinner(){
  const w=G.winner;
  const mine = w && (w.id===G.myId || (!G.online && !w.ai));
  flash(w ? (mine?"🏆 YOU WIN!":`${w.name} WINS`) : "DRAW", true);
  el("fireBtn").disabled=true;
  ["angle","power","weapon"].forEach(id=>el(id).disabled=true);
  document.querySelectorAll(".mini").forEach(b=>b.disabled=true);
  if(!document.getElementById("againBtn")){
    const b=document.createElement("button"); b.id="againBtn"; b.textContent="PLAY AGAIN";
    b.style.cssText="position:absolute;top:58%;left:50%;transform:translateX(-50%);z-index:40;"+
      "background:var(--accent);color:#1a1200;border:none;padding:12px 30px;border-radius:9px;"+
      "font-family:var(--mono);font-weight:700;letter-spacing:2px;cursor:pointer;pointer-events:auto;";
    b.onclick=()=>location.reload();
    document.getElementById("hud").appendChild(b);
  }
}

// ---------- input ----------
function bindControls(){
  el("angle").addEventListener("input",e=>{ const t=currentTank(); if(t){t.angle=+e.target.value; el("angleVal").textContent=Math.round(t.angle)+"°";}});
  el("power").addEventListener("input",e=>{ const t=currentTank(); if(t){t.power=+e.target.value; el("powerVal").textContent=Math.round(t.power);}});
  el("weapon").addEventListener("change",e=>{ const t=currentTank(); if(t) t.weapon=e.target.value; });
  document.querySelectorAll(".mini").forEach(b=>b.addEventListener("click",()=>{
    const t=currentTank(); if(!t) return; const a=b.dataset.act;
    if(a==="angle-") t.angle=clamp(t.angle-1,0,180); if(a==="angle+") t.angle=clamp(t.angle+1,0,180);
    if(a==="power-") t.power=clamp(t.power-1,0,100); if(a==="power+") t.power=clamp(t.power+1,0,100);
    syncHudFromTank(t);
  }));
  el("fireBtn").addEventListener("click",doFire);
  // drive buttons — press-and-hold to keep moving
  document.querySelectorAll(".drive").forEach(b=>bindHold(b, ()=>drive(+b.dataset.dir)));
  window.addEventListener("keydown",e=>{
    if(G.mode!=="playing"||!isMyTurn()||G.phase!=="aim") return;
    const t=currentTank(); if(!t) return; let h=false;
    // arrows move fast; hold Shift for a bigger jump, the +/- buttons stay fine (1)
    const aStep=e.shiftKey?15:4, pStep=e.shiftKey?12:3;
    if(e.key==="ArrowLeft"){t.angle=clamp(t.angle+aStep,0,180);h=true;}
    if(e.key==="ArrowRight"){t.angle=clamp(t.angle-aStep,0,180);h=true;}
    if(e.key==="ArrowUp"){t.power=clamp(t.power+pStep,0,100);h=true;}
    if(e.key==="ArrowDown"){t.power=clamp(t.power-pStep,0,100);h=true;}
    if(e.key===","||e.key==="<"){e.preventDefault();drive(-1);return;}
    if(e.key==="."||e.key===">"){e.preventDefault();drive(1);return;}
    if(e.code==="Space"){e.preventDefault();doFire();return;}
    if(h){e.preventDefault();syncHudFromTank(t);}
  });
}
// run fn once on press, then repeat while held (mouse + touch)
function bindHold(btn, fn){
  let iv=null;
  const start=(e)=>{ if(btn.disabled) return; e.preventDefault(); fn(); clearInterval(iv); iv=setInterval(fn,70); };
  const stop=()=>{ clearInterval(iv); iv=null; };
  btn.addEventListener("mousedown",start); btn.addEventListener("touchstart",start,{passive:false});
  ["mouseup","mouseleave","touchend","touchcancel"].forEach(ev=>btn.addEventListener(ev,stop));
}
function doFire(){
  if(G.mode!=="playing"||G.phase!=="aim"||!isMyTurn()) return;
  const t=currentTank(); if(!t||!t.alive) return;
  // resolve + consume ammo (baby is free/unlimited)
  const inv=(t.wallet&&t.wallet.inv)||{};
  if(t.weapon!=="baby" && !(inv[t.weapon]>0)) t.weapon="baby";
  const wid=t.weapon;
  if(wid!=="baby" && t.wallet){ inv[wid]--; if(inv[wid]<=0) delete inv[wid]; }
  if(G.online) net.send({type:"fire", angle:t.angle, power:t.power, weapon:wid, x:t.x});
  startShot(t);
}
// drive the active tank; costs 1 fuel per px, blocked by walls + other tanks
function drive(dir){
  if(!(G.mode==="playing"&&G.phase==="aim"&&isMyTurn())) return;
  const t=currentTank(); if(!t||!t.alive||t.fuel<=0) return;
  const step=Math.min(DRIVE_STEP, t.fuel);
  let nx=clamp(t.x+dir*step, 18, W-18);
  for(const o of G.tanks){ if(o!==t && o.alive && Math.abs(o.x-nx)<TANK_R*2){ nx=t.x; break; } }
  const moved=Math.abs(nx-t.x);
  if(moved<1) return;
  t.fuel-=moved; t.x=nx; t.y=G.ground[clamp(Math.round(nx),0,W-1)];
  updateHud();
}
function startShot(t){
  G.phase="flying"; beginShot(t); el("fireBtn").disabled=true;
  document.querySelectorAll(".mini,#angle,#power,#weapon").forEach(x=>x.disabled=true);
}

// ---------- AI ----------
function maybeAiTurn(){
  const t=currentTank();
  if(!G.online && t && t.ai && t.alive && G.phase==="aim"){ setTimeout(aiPlay, 750); }
  updateHud();
}
// AI skill tiers. ang/pow = max ± error dialed into the final shot; wind =
// fraction of the true wind the gunner actually compensates for (the rest
// drifts); best = chance it picks the smartest target vs. a random one.
const AI_SKILLS = {
  rookie:  { label:"Rookie",  ang:13,  pow:16,  wind:0.20, best:0.45 },
  gunner:  { label:"Gunner",  ang:7,   pow:9,   wind:0.55, best:0.60 },
  veteran: { label:"Veteran", ang:3,   pow:4,   wind:0.85, best:0.80 },
  cyborg:  { label:"Cyborg",  ang:0.8, pow:1.5, wind:1.00, best:0.95 },
};
function aiSkill(t){ return AI_SKILLS[t&&t.skill] || AI_SKILLS.gunner; }
function aiPlay(){
  const t=currentTank(); if(!t||!t.ai||G.phase!=="aim") return;
  const sk=aiSkill(t);
  // target the weakest/closest living opponent — weaker gunners pick worse
  const targets=G.tanks.filter(x=>x.alive && x!==t);
  if(!targets.length) return;
  targets.sort((a,b)=> (a.health - b.health) || (Math.abs(a.x-t.x)-Math.abs(b.x-t.x)));
  const tgt = Math.random()<sk.best ? targets[0] : targets[Math.floor(Math.random()*targets.length)];
  // the gunner only "reads" part of the wind — it solves against perceived wind,
  // so an imperfect read leaves the shell to drift on the real wind.
  const perceived = G.wind*sk.wind;
  // coarse search then refine around the best solution
  let bestAngle=tgt.x>t.x?50:130, bestPow=60, bestErr=1e9;
  for(let a=12;a<=168;a+=3){ for(let pw=25;pw<=100;pw+=4){
    const err=simulateError(t,a,pw,tgt,perceived); if(err<bestErr){bestErr=err;bestAngle=a;bestPow=pw;}
  }}
  for(let a=bestAngle-3;a<=bestAngle+3;a+=1){ for(let pw=bestPow-4;pw<=bestPow+4;pw+=1){
    const aa=clamp(a,0,180), pp=clamp(pw,5,100); const err=simulateError(t,aa,pp,tgt,perceived);
    if(err<bestErr){bestErr=err;bestAngle=aa;bestPow=pp;}
  }}
  // skill-scaled imprecision layered on top of the (wind-blind) solution
  t.angle=clamp(bestAngle+(Math.random()*2-1)*sk.ang,0,180);
  t.power=clamp(bestPow+(Math.random()*2-1)*sk.pow,5,100);
  // pick from owned arsenal; prefer a bigger blast when the aim is loose
  const inv=(t.wallet&&t.wallet.inv)||{};
  const owned=WEAPONS.filter(w=>w.id!=="baby" && inv[w.id]>0);
  if(owned.length && (bestErr>28 || Math.random()<0.6)){
    owned.sort((a,b)=> (bestErr>28 ? b.radius-a.radius : Math.random()-0.5));
    t.weapon=owned[0].id; inv[t.weapon]--; if(inv[t.weapon]<=0) delete inv[t.weapon];
  } else t.weapon="baby";
  syncHudFromTank(t);
  setTimeout(()=>{ if(G.phase==="aim") startShot(t); }, 450);
}
function simulateError(t, angle, power, tgt, wind){
  if(wind===undefined) wind=G.wind;
  const th=angle*Math.PI/180, sp=power*POWER_SCALE;
  let x=t.x+Math.cos(th)*18, y=t.y-9-Math.sin(th)*18;
  let vx=Math.cos(th)*sp, vy=-Math.sin(th)*sp; let best=1e9;
  for(let i=0;i<400;i++){ vy+=GRAV; vx+=wind*WIND_SCALE; x+=vx; y+=vy;
    const d=Math.hypot(x-tgt.x,y-(tgt.y-8)); if(d<best)best=d;
    if(x<0||x>W||y>H) break;
    const gx=clamp(Math.round(x),0,W-1); if(y>=G.ground[gx]) break;
  }
  return best;
}

// ---------- menu / lobby ----------
let myName="", pendingRoom="";
function showScreen(s){
  el("menu").classList.toggle("hidden",s!=="menu");
  el("lobby").classList.toggle("hidden",s!=="lobby");
  el("hud").classList.toggle("hidden",s!=="game");
  el("shop").classList.toggle("hidden",s!=="shop");
}
function initMenu(){
  el("verTag").textContent="v"+(window.SCORCHED_CONFIG?.version||"1");
  buildWeaponSelect();
  document.querySelectorAll(".tab").forEach(tb=>tb.addEventListener("click",()=>{
    document.querySelectorAll(".tab").forEach(x=>x.classList.remove("active")); tb.classList.add("active");
    ["online","local","help"].forEach(n=>el("tab-"+n).classList.toggle("hidden",n!==tb.dataset.tab));
  }));
  el("nameInput").value=localStorage.getItem("scorched_name")||"";
  el("practiceBtn").addEventListener("click",startPractice);
  el("createBtn").addEventListener("click",()=>joinRoom(""));          // blank => new public room
  el("joinBtn").addEventListener("click",()=>joinRoom(el("roomInput").value)); // typed code => private
  el("refreshBtn").addEventListener("click",()=>net.send({type:"list"}));
  el("startBtn").addEventListener("click",()=>net.send({type:"start", rounds:+el("lobbyRounds").value||3}));
  el("lobbyCap").addEventListener("change",()=>net.send({type:"setcap", cap:+el("lobbyCap").value||2}));
  el("shopReady").addEventListener("click",shopReadyClick);
  el("leaveBtn").addEventListener("click",()=>location.reload());
  el("roomInput").addEventListener("input",e=>e.target.value=e.target.value.toUpperCase().replace(/[^A-Z0-9]/g,""));
  // auto-fill room from URL hash — an invite link opens the code-join drawer
  if(location.hash.length>1){ el("roomInput").value=location.hash.slice(1).toUpperCase();
    const dj=document.querySelector(".code-join"); if(dj) dj.open=true; }
  net.connect();
}

function startPractice(){
  const n=+el("localCount").value;
  const diff=(el("localDiff")&&el("localDiff").value)||"gunner";
  const sk=AI_SKILLS[diff]||AI_SKILLS.gunner;
  myName=(el("nameInput").value.trim()||"You").slice(0,12);
  localStorage.setItem("scorched_name",myName);
  const players=[{id:"me",name:myName,color:COLORS[0],ai:false}];
  for(let i=1;i<n;i++) players.push({id:"ai"+i,name:sk.label+"-"+i,color:COLORS[i%COLORS.length],ai:true,skill:diff});
  G.online=false; G.myId="me";
  G.wallets={}; G.wins={}; G.round=1; G.roundsTotal=clamp(+el("localRounds").value||3,1,10);
  startGame(hashSeed("local"+n+performance.now()), players, 0, Math.round((Math.random()*2-1)*50));
}

function startGame(seed, players, turn, wind){
  G.seed=seed; genTerrain(seed); placeTanks(players, seed);
  G.turn=turn; G.wind=wind; G.phase="aim"; G.mode="playing"; G.winner=null;
  G.explosions=[]; G.particles=[]; G.fires=[]; G.proj=null; G.pending=[];
  el("roomCode").textContent = G.online ? (net.room||"—") : "practice";
  showScreen("game"); syncHudFromTank(currentTank()); updateHud(); maybeAiTurn();
}

// ---------- rounds + shop ----------
function matchWinnerTank(){
  let best=null, bestW=-1;
  for(const t of G.tanks){ const w=G.wins[t.id]||0; if(w>bestW){ bestW=w; best=t; } }
  return best;
}
function localRoundEnd(winner){
  if(winner) G.wins[winner.id]=(G.wins[winner.id]||0)+1;
  if(G.round<G.roundsTotal) openShop(winner?winner.id:null);
  else { G.winner=matchWinnerTank(); G.phase="over"; showMatchWinner(); }
}
function startNextRoundLocal(){
  G.round++;
  const players=G.tanks.map(t=>({id:t.id,name:t.name,color:t.color,ai:t.ai,skill:t.skill}));
  const turn=(G.round-1)%players.length;
  startGame(hashSeed("local"+G.round+"_"+G.seed), players, turn, Math.round((Math.random()*2-1)*50));
}
// simple AI shopping: spend down on the biggest affordable specials
function aiBuy(t){
  if(!t.wallet) return; let guard=0;
  while(guard++<8){
    const affordable=buyableWeapons().filter(w=>w.price<=t.wallet.cash);
    if(!affordable.length) break;
    if(Math.random()<0.25) break; // sometimes save up
    const w=affordable[Math.floor(Math.random()*affordable.length)];
    t.wallet.cash-=w.price; t.wallet.inv[w.id]=(t.wallet.inv[w.id]||0)+(w.pack||5);
  }
}
function openShop(winnerId){
  const winner=G.tanks.find(t=>t.id===winnerId);
  el("shopTitle").textContent = winner ? `${winner.name} wins round ${G.round}` : `Round ${G.round} — draw`;
  el("shopSub").textContent = `Gear up for round ${Math.min(G.round+1,G.roundsTotal)} of ${G.roundsTotal}`;
  if(!G.online){ for(const t of G.tanks){ if(t.ai) aiBuy(t); } }
  renderShop();
  el("shopReady").disabled=false; el("shopReady").textContent="READY";
  showScreen("shop");
}
function renderShop(){
  const me=myTank(), inv=(me&&me.wallet&&me.wallet.inv)||{};
  // scoreboard
  const sb=el("shopScore"); sb.innerHTML="";
  G.tanks.slice().sort((a,b)=>(G.wins[b.id]||0)-(G.wins[a.id]||0)).forEach(t=>{
    const d=document.createElement("div"); d.className="sc-row"+(t.id===G.myId?" me":"");
    d.innerHTML=`<span class="dot" style="background:${t.color}"></span><span class="nm">${esc(t.name)}</span><span class="w">${G.wins[t.id]||0} ★</span>`;
    sb.appendChild(d);
  });
  el("shopCash").textContent="$"+((me&&me.wallet?me.wallet.cash:0)).toLocaleString();
  // buy list
  const list=el("shopList"); list.innerHTML="";
  for(const w of buyableWeapons()){
    const own=inv[w.id]||0, afford=me&&me.wallet&&me.wallet.cash>=w.price;
    const row=document.createElement("div"); row.className="buy-row";
    row.innerHTML=`<span class="bn">${w.name}</span><span class="bo">${own?("×"+own):""}</span>`+
      `<button class="buy" data-w="${w.id}" ${afford?"":"disabled"}>$${w.price.toLocaleString()} <small>+${w.pack}</small></button>`;
    list.appendChild(row);
  }
  list.querySelectorAll(".buy").forEach(b=>b.addEventListener("click",()=>buyWeapon(b.dataset.w)));
}
function buyWeapon(id){
  const me=myTank(), w=weaponById(id);
  if(!me||!me.wallet||me.wallet.cash<w.price) return;
  me.wallet.cash-=w.price; me.wallet.inv[id]=(me.wallet.inv[id]||0)+(w.pack||5);
  renderShop();
}
function shopReadyClick(){
  el("shopReady").disabled=true; el("shopReady").textContent="waiting for others…";
  if(G.online) net.send({type:"ready"});
  else startNextRoundLocal();
}
function showMatchWinner(){
  const w=G.winner;
  const mine = w && (w.id===G.myId);
  const wc=w?(G.wins[w.id]||0):0;
  flash(w ? `${mine?"🏆 YOU WIN THE MATCH":w.name+" WINS THE MATCH"} (${wc}★)` : "DRAW MATCH", true);
  el("fireBtn").disabled=true;
  ["angle","power","weapon"].forEach(id=>el(id).disabled=true);
  document.querySelectorAll(".mini,.drive").forEach(b=>b.disabled=true);
  showScreen("game");
  if(!document.getElementById("againBtn")){
    const b=document.createElement("button"); b.id="againBtn"; b.textContent="PLAY AGAIN";
    b.style.cssText="position:absolute;top:58%;left:50%;transform:translateX(-50%);z-index:40;"+
      "background:var(--accent);color:#1a1200;border:none;padding:12px 30px;border-radius:9px;"+
      "font-family:var(--mono);font-weight:700;letter-spacing:2px;cursor:pointer;pointer-events:auto;";
    b.onclick=()=>location.reload();
    document.getElementById("hud").appendChild(b);
  }
}

// ---------- networking ----------
const net = {
  ws:null, room:null, connected:false, players:[], host:false, retry:0, max:6, cap:2,
  connect(){
    const url=window.SCORCHED_CONFIG.serverUrl;
    setNetStatus("connecting…");
    try{ this.ws=new WebSocket(url); }catch(e){ setNetStatus("no server — practice works offline",true); return; }
    this.ws.onopen=()=>{ this.connected=true; this.retry=0; setNetStatus("connected · ready",false,true);
      if(!this.room) this.send({type:"list"}); }; // subscribe to the public games list while in the menu
    this.ws.onclose=()=>{ this.connected=false; if(G.mode==="playing"&&G.online){/*keep playing snapshot*/} setNetStatus("offline — practice still works",true); this._reconnect(); };
    this.ws.onerror=()=>{ setNetStatus("server unreachable — practice works offline",true); };
    this.ws.onmessage=(ev)=>{ let m; try{m=JSON.parse(ev.data);}catch{return;} this.handle(m); };
  },
  _reconnect(){ if(this.retry>4) return; this.retry++; setTimeout(()=>{ if(!this.connected) this.connect(); }, 1500*this.retry); },
  send(o){ if(this.ws&&this.ws.readyState===1){ if(o.room===undefined) o.room=this.room; this.ws.send(JSON.stringify(o)); } },
  handle(m){
    switch(m.type){
      case "roomList": renderRoomList(m.rooms); break;
      case "joined":
        this.room=m.room; this.host=m.host; G.myId=m.id; this.max=m.max||6; this.cap=m.cap||2;
        el("lobbyCode").textContent=m.room; location.hash=m.room;
        el("chatLog").innerHTML="";
        showScreen("lobby"); this.renderLobby(m.players);
        addChat({system:true, text:`you joined room ${m.room}`});
        break;
      case "chat": addChat(m); break;
      case "roster": this.players=m.players; if(m.cap) this.cap=m.cap;
        this.host=m.players.find(p=>p.id===G.myId)?.host; this.renderLobby(m.players); break;
      case "start":
        G.online=true;
        G.round=m.round||1; G.roundsTotal=m.roundsTotal||1; G.wins=m.wins||{};
        if(G.round===1) G.wallets={}; // fresh economy for a new match; later rounds keep it
        startGame(m.seed>>>0, m.players.map(p=>({id:p.id,name:p.name,color:p.color,ai:false})), m.turn, m.wind);
        break;
      case "aim": {
        // live barrel/position from the active opponent — mirror it as they aim/drive
        if(G.phase!=="aim" && G.phase!=="wait") break;
        const t=G.tanks.find(x=>x.id===m.by);
        if(t && t.alive && m.by!==G.myId && G.turn===G.tanks.indexOf(t)){
          if(typeof m.angle==="number") t.angle=clamp(m.angle,0,180);
          if(typeof m.power==="number") t.power=clamp(m.power,0,100);
          if(typeof m.x==="number"){ t.x=clamp(m.x,0,W-1); t.y=G.ground[clamp(Math.round(t.x),0,W-1)]; }
        }
        break; }
      case "fire": {
        // a remote player fired — sync their (possibly driven) position, then animate
        const t=G.tanks.find(x=>x.id===m.by); if(t && G.turn===G.tanks.indexOf(t)){
          if(typeof m.x==="number"){ t.x=clamp(m.x,0,W-1); t.y=G.ground[clamp(Math.round(t.x),0,W-1)]; }
          t.angle=m.angle; t.power=m.power; t.weapon=m.weapon; startShot(t);
        }
        break; }
      case "roundover": {
        if(m.sync) applySnapshot(m.sync);
        G.wins=m.wins||G.wins; G.round=m.round||G.round; G.roundsTotal=m.roundsTotal||G.roundsTotal;
        G.proj=null; G.pending=[]; G.explosions=[]; G.fires=[]; G.phase="roundover";
        openShop(m.winnerId);
        break; }
      case "matchover":
        if(G.phase==="over") break;
        if(m.sync) applySnapshot(m.sync);
        G.wins=m.wins||G.wins; G.winner=G.tanks.find(t=>t.id===m.winnerId)||matchWinnerTank();
        G.phase="over"; showMatchWinner();
        break;
      case "shotdone": {
        // authoritative snapshot from actor. Cancel any still-animating local
        // projectile so we don't double-apply damage/terrain, then snap.
        G.proj=null; G.pending=[]; G.explosions=[]; G.particles=[]; G.phase="wait";
        if(m.sync) applySnapshot(m.sync);
        updateHud();
        break; }
      case "turn":
        G.turn=m.turn; G.wind=m.wind; G.phase="aim"; G.proj=null; G.pending=[]; G.explosions=[];
        syncHudFromTank(currentTank()); updateHud();
        break;
      case "gameover":
        if(G.phase==="over") break;
        applySnapshot(m.sync||{}); G.winner=G.tanks.find(t=>t.id===m.winner)||null; G.phase="over"; showWinner();
        break;
      case "error": setNetStatus(m.msg||"error",true); break;
      case "left": if(m.players) this.renderLobby(m.players); break;
    }
  },
  renderLobby(players){
    this.players=players||[];
    const n=this.players.length, cap=Math.max(n, this.cap||2);
    el("lobbyCount").textContent=`${n} / ${cap}`;
    const box=el("lobbyPlayers"); box.innerHTML="";
    this.players.forEach((p)=>{ const d=document.createElement("div"); d.className="lp";
      const you=p.id===G.myId?'<span class="you">YOU</span>':'';
      d.innerHTML=`<span class="dot" style="background:${p.color}"></span><span class="nm">${esc(p.name)}</span>${you}${p.host?'<span class="host">HOST</span>':''}`; box.appendChild(d); });
    for(let i=n;i<cap;i++){ const d=document.createElement("div"); d.className="lp empty";
      d.innerHTML=`<span class="dot"></span><span class="nm">empty slot</span>`; box.appendChild(d); }
    const meHost=this.players.find(p=>p.id===G.myId)?.host;
    el("lobbyRounds").disabled=!meHost;
    el("lobbyCap").disabled=!meHost;
    if(this.cap) el("lobbyCap").value=String(this.cap);
    el("roundsHint").textContent = meHost ? "host sets the number of rounds" : "host chooses the number of rounds";
    el("capHint").textContent = meHost ? "host sets the room size" : "room size set by host";
    el("startBtn").classList.toggle("hidden",!meHost || n<2);
    el("lobbyWait").classList.toggle("hidden", !!(meHost && n>=2));
    el("lobbyWait").textContent = n<2
      ? "waiting for another player… launch as soon as one more joins"
      : (meHost ? "" : "waiting for host to launch…");
  },
};
function esc(s){ return String(s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c])); }
function addChat(m){
  const log=el("chatLog"); if(!log) return;
  const d=document.createElement("div");
  if(m.system){ d.className="cm sys"; d.textContent=m.text; }
  else{ d.className="cm"; const mine=m.id===G.myId;
    d.innerHTML=`<b style="color:${m.color||'#9fb2c8'}">${esc(m.name||"?")}${mine?" (you)":""}</b> ${esc(m.text)}`; }
  log.appendChild(d);
  while(log.childNodes.length>60) log.removeChild(log.firstChild);
  log.scrollTop=log.scrollHeight;
}
function setNetStatus(t,err,ok){ const s=el("netStatus"); s.textContent=t; s.className="status"+(err?" err":ok?" ok":""); }

function joinRoom(code){
  myName=(el("nameInput").value.trim()||"Tank").slice(0,12);
  localStorage.setItem("scorched_name",myName);
  const room=(code||"").trim().toUpperCase();
  if(!net.connected){ setNetStatus("still connecting to server…",true); return; }
  net.send({type:"join", name:myName, room:room||null});
}
function renderRoomList(list){
  const box=el("roomList"); if(!box) return;
  box.innerHTML="";
  if(!list || !list.length){
    box.innerHTML='<div class="rl-empty">no open games right now — create one below</div>';
    return;
  }
  list.forEach(r=>{
    const row=document.createElement("div"); row.className="rl-row";
    row.innerHTML=`<span class="rl-host">${esc(r.host)}</span>`+
      `<span class="rl-meta">${r.count}/${r.cap} · ${r.rounds} rnd</span>`+
      `<button class="rl-join" data-code="${r.code}">JOIN</button>`;
    box.appendChild(row);
  });
  box.querySelectorAll(".rl-join").forEach(b=>b.addEventListener("click",()=>joinRoom(b.dataset.code)));
}

// online turn handoff: when actor finishes, it sends shotdone; server then emits turn.
// Non-actors need to run afterShotSettled without sending. We detect settle in update().

// copy invite link
function inviteUrl(){ return location.origin+location.pathname+"#"+(net.room||el("lobbyCode").textContent); }
el("copyLinkBtn").addEventListener("click",async()=>{
  const url=inviteUrl(), btn=el("copyLinkBtn"), was=btn.textContent;
  let ok=false;
  try{ await navigator.clipboard.writeText(url); ok=true; }
  catch{ try{ const ta=document.createElement("textarea"); ta.value=url; ta.style.position="fixed"; ta.style.opacity="0";
    document.body.appendChild(ta); ta.select(); ok=document.execCommand("copy"); document.body.removeChild(ta); }catch{} }
  btn.textContent = ok ? "✓ link copied!" : "⚠ copy failed — "+url;
  btn.classList.toggle("copied",ok);
  clearTimeout(btn._t); btn._t=setTimeout(()=>{ btn.textContent=was; btn.classList.remove("copied"); }, 1800);
});

// lobby chat
el("chatForm").addEventListener("submit",(e)=>{
  e.preventDefault();
  const inp=el("chatInput"), text=inp.value.trim();
  if(!text) return;
  if(net.connected) net.send({type:"chat", text});
  inp.value="";
});

// ---------- boot ----------
buildWeaponSelect(); bindControls(); initMenu();
requestAnimationFrame(loop);

// expose a tiny bit for debugging
window.__G=G; window.net=net; window.__ai={play:aiPlay, skills:AI_SKILLS};
})();
