/* SCORCHED relay — a tiny stateless-ish WebSocket server.
   It never runs game physics. It only:
     - assigns players to rooms (6-char codes)
     - tracks turn order + per-turn wind
     - relays the acting player's fire + authoritative snapshot
   Memory footprint is a handful of small objects per active room. */
"use strict";
const http = require("http");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 8080;
const COLORS = ["#4da3ff","#ff5d5d","#5be08a","#ffcf4d","#c98bff","#ff9d4d","#4de0d0","#ff7bd0"];
const MAX_PLAYERS = 6;

/** rooms: code -> { players:[{id,name,color,ws,host,alive,slot}], started, turnPtr,
 *  wind, seed, roundsTotal, round, wins:{id:count}, phase, ready:Set, cap, public } */
const rooms = new Map();
// sockets sitting in the menu that want live updates of joinable public rooms
const browsers = new Set();
const clamp = (v,a,b) => v<a?a:v>b?b:v;

// open public rooms that still have room for one more player
function roomListPayload(){
  const list = [];
  for (const [rc, room] of rooms){
    if (room.started || room.public===false) continue;
    const cap = room.cap || MAX_PLAYERS;
    if (room.players.length < 1 || room.players.length >= cap) continue;
    const host = room.players.find(p=>p.host) || room.players[0];
    list.push({ code:rc, host:host?host.name:"?", count:room.players.length, cap, rounds:room.roundsTotal||3 });
  }
  return list;
}
function pushRoomList(){
  const msg = { type:"roomList", rooms:roomListPayload() };
  for (const ws of browsers) send(ws, msg);
}

const server = http.createServer((req, res) => {
  if (req.url === "/health" || req.url === "/") {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("scorched relay ok · rooms=" + rooms.size);
  } else { res.writeHead(404); res.end(); }
});

const wss = new WebSocketServer({ server });

function code() {
  const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let c; do { c = ""; for (let i=0;i<4;i++) c += A[(Math.random()*A.length)|0]; } while (rooms.has(c));
  return c;
}
const uid = () => Math.random().toString(36).slice(2,10);
function send(ws, obj){ if(ws && ws.readyState===1) ws.send(JSON.stringify(obj)); }
function broadcast(room, obj, exceptWs){ for(const p of room.players){ if(p.ws!==exceptWs) send(p.ws, obj); } }
function roster(room){ return room.players.map(p=>({id:p.id,name:p.name,color:p.color,host:p.host})); }

function pickWind(){ return Math.round((Math.random()*2-1)*50); }

function nextAlive(room){
  const n = room.players.length; if(n===0) return -1;
  for(let k=0;k<n;k++){ room.turnPtr=(room.turnPtr+1)%n; if(room.players[room.turnPtr]?.alive) return room.turnPtr; }
  return -1;
}
function aliveCount(room){ return room.players.filter(p=>p.alive).length; }

function startGame(room, rounds){
  room.started = true;
  room.roundsTotal = clamp(parseInt(rounds,10)||3, 1, 10);
  room.round = 1;
  room.wins = {};
  room.phase = "playing";
  room.ready = new Set();
  room.seed = (Math.random()*0xffffffff)>>>0;
  room.turnPtr = 0;
  room.wind = pickWind();
  room.players.forEach((p,i)=>{ p.alive=true; p.slot=i; });
  const players = room.players.map(p=>({id:p.id,name:p.name,color:p.color}));
  broadcast(room, { type:"start", seed:room.seed, players, turn:0, wind:room.wind,
    round:room.round, roundsTotal:room.roundsTotal, wins:room.wins });
}

// begin the next round of an ongoing match (fresh terrain, kept economy)
function startNextRound(room){
  room.round++;
  room.phase = "playing";
  room.ready = new Set();
  room.seed = (Math.random()*0xffffffff)>>>0;
  room.wind = pickWind();
  room.turnPtr = (room.round-1) % room.players.length; // rotate who opens
  room.players.forEach((p,i)=>{ p.alive=true; p.slot=i; });
  const players = room.players.map(p=>({id:p.id,name:p.name,color:p.color}));
  broadcast(room, { type:"start", seed:room.seed, players, turn:room.turnPtr, wind:room.wind,
    round:room.round, roundsTotal:room.roundsTotal, wins:room.wins });
}

// once everyone still connected has readied up, advance
function maybeAdvanceRound(room){
  if(room.phase!=="shopping") return;
  const allReady = room.players.length>0 && room.players.every(p=>room.ready.has(p.id));
  if(allReady) startNextRound(room);
}

function matchWinnerId(room){
  let best=null, bw=-1;
  for(const p of room.players){ const w=room.wins[p.id]||0; if(w>bw){ bw=w; best=p.id; } }
  return best;
}

wss.on("connection", (ws) => {
  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });
  let myRoom=null, me=null;

  ws.on("message", (data) => {
    let m; try { m = JSON.parse(data); } catch { return; }

    // a menu client asking for (and subscribing to) the public room list
    if (m.type === "list") {
      browsers.add(ws);
      send(ws, { type:"roomList", rooms:roomListPayload() });
      return;
    }

    if (m.type === "join") {
      const wantCode = !!(m.room && m.room.trim());
      let rc = (m.room||"").toUpperCase();
      let room;
      if (rc && rooms.has(rc)) {
        room = rooms.get(rc);
        if (room.started) { send(ws,{type:"error",msg:"game already in progress"}); return; }
        if (room.players.length >= (room.cap||MAX_PLAYERS)){ send(ws,{type:"error",msg:"room full"}); return; }
      } else {
        rc = rc && !rooms.has(rc) ? rc.slice(0,6) : code();
        // typed/linked code => private (invite only); blank => public & listed
        room = { players:[], started:false, turnPtr:0, wind:0, seed:0,
                 roundsTotal:3, round:1, wins:{}, phase:"lobby", ready:new Set(),
                 cap:2, public:!wantCode };
        rooms.set(rc, room);
      }
      me = { id:uid(), name:(m.name||"Tank").slice(0,12), color:COLORS[room.players.length%COLORS.length], ws, host:room.players.length===0, alive:true, slot:room.players.length };
      room.players.push(me); myRoom=room; ws._rc=rc;
      browsers.delete(ws); // now in a room, no longer browsing
      send(ws, { type:"joined", room:rc, id:me.id, host:me.host, players:roster(room), max:MAX_PLAYERS, cap:room.cap });
      broadcast(room, { type:"roster", players:roster(room), cap:room.cap }, ws);
      broadcast(room, { type:"chat", system:true, text:`${me.name} joined` }, ws);
      pushRoomList();
      return;
    }

    if (!myRoom || !me) return;

    if (m.type === "setcap") {
      if (!me.host || myRoom.started) return;
      // never below the current headcount (min 2) or above the hard max
      myRoom.cap = clamp(parseInt(m.cap,10)||MAX_PLAYERS, Math.max(2, myRoom.players.length), MAX_PLAYERS);
      broadcast(myRoom, { type:"roster", players:roster(myRoom), cap:myRoom.cap });
      pushRoomList();
      return;
    }

    if (m.type === "start") {
      if (!me.host || myRoom.started || myRoom.players.length<2) return;
      startGame(myRoom, m.rounds);
      pushRoomList(); // room is now in-game -> drop it from the public list
      return;
    }

    if (m.type === "ready") {
      if (myRoom.phase !== "shopping") return;
      myRoom.ready.add(me.id);
      broadcast(myRoom, { type:"readyState", ready:[...myRoom.ready] });
      maybeAdvanceRound(myRoom);
      return;
    }

    if (m.type === "chat") {
      const text = (typeof m.text==="string" ? m.text : "").trim().slice(0,200);
      if (!text) return;
      broadcast(myRoom, { type:"chat", id:me.id, name:me.name, color:me.color, text });
      return;
    }

    if (m.type === "aim") {
      // live barrel/position updates while the active player is aiming/driving.
      // Stateless relay to the other players so they see it move in real time.
      if (!myRoom.started) return;
      if (myRoom.players[myRoom.turnPtr]?.id !== me.id) return;
      broadcast(myRoom, { type:"aim", by:me.id, angle:m.angle, power:m.power, x:m.x }, ws);
      return;
    }

    if (m.type === "fire") {
      // only the current player may fire; relay to others for animation
      if (!myRoom.started) return;
      if (myRoom.players[myRoom.turnPtr]?.id !== me.id) return;
      broadcast(myRoom, { type:"fire", by:me.id, angle:m.angle, power:m.power, weapon:m.weapon, x:m.x }, ws);
      return;
    }

    if (m.type === "shotdone") {
      if (!myRoom.started) return;
      if (myRoom.players[myRoom.turnPtr]?.id !== me.id) return;
      // apply authoritative alive info from the actor
      if (m.sync && Array.isArray(m.sync.tanks)) {
        for (const st of m.sync.tanks) { const p=myRoom.players.find(p=>p.id===st.id); if(p) p.alive=!!st.alive; }
      }
      // relay snapshot to others
      broadcast(myRoom, { type:"shotdone", sync:m.sync }, ws);
      // resolve next turn / round over / match over
      if (aliveCount(myRoom) <= 1) {
        const winner = myRoom.players.find(p=>p.alive);
        if (winner) myRoom.wins[winner.id] = (myRoom.wins[winner.id]||0) + 1;
        if (myRoom.round < myRoom.roundsTotal) {
          // round done, but the match continues -> everyone visits the shop
          myRoom.phase = "shopping";
          myRoom.ready = new Set();
          const msg = { type:"roundover", winnerId:winner?winner.id:null, round:myRoom.round,
            roundsTotal:myRoom.roundsTotal, wins:myRoom.wins, sync:m.sync };
          broadcast(myRoom, msg); send(ws, msg);
        } else {
          const msg = { type:"matchover", winnerId:matchWinnerId(myRoom), wins:myRoom.wins, sync:m.sync };
          broadcast(myRoom, msg); send(ws, msg);
          myRoom.started=false; myRoom.phase="lobby";
        }
      } else {
        const next = nextAlive(myRoom);
        myRoom.wind = pickWind();
        broadcast(myRoom, { type:"turn", turn:next, wind:myRoom.wind });
        send(ws, { type:"turn", turn:next, wind:myRoom.wind });
      }
      return;
    }
  });

  ws.on("close", () => {
    browsers.delete(ws);
    if (!myRoom || !me) return;
    const idx = myRoom.players.indexOf(me);
    const wasCurrent = myRoom.started && myRoom.players[myRoom.turnPtr]?.id === me.id;
    if (idx>=0) myRoom.players.splice(idx,1);
    if (myRoom.players.length===0){ rooms.delete(ws._rc); pushRoomList(); return; }
    // reassign host
    if (me.host) myRoom.players[0].host = true;
    // fix turn pointer
    if (myRoom.turnPtr>=myRoom.players.length) myRoom.turnPtr=0;
    // if they were in the shop, drop their ready flag and maybe proceed
    if (myRoom.ready) myRoom.ready.delete(me.id);
    if (myRoom.phase==="shopping"){
      broadcast(myRoom, { type:"left", id:me.id, players:roster(myRoom) });
      maybeAdvanceRound(myRoom);
      return;
    }
    if (!myRoom.started){
      broadcast(myRoom, { type:"roster", players:roster(myRoom), cap:myRoom.cap });
      broadcast(myRoom, { type:"chat", system:true, text:`${me.name} left` });
      pushRoomList(); // seat freed up -> reflect in public list
    } else {
      broadcast(myRoom, { type:"left", id:me.id, players:roster(myRoom) });
      if (aliveCount(myRoom) <= 1){
        const winner = myRoom.players.find(p=>p.alive);
        broadcast(myRoom, { type:"gameover", winner:winner?winner.id:null });
        myRoom.started=false;
      } else if (wasCurrent){
        // current player left mid-turn -> advance
        myRoom.turnPtr = (idx-1+myRoom.players.length)%myRoom.players.length;
        const next = nextAlive(myRoom); myRoom.wind=pickWind();
        broadcast(myRoom, { type:"turn", turn:next, wind:myRoom.wind });
      }
    }
  });
});

// heartbeat to drop dead sockets (keeps memory tiny)
setInterval(() => {
  wss.clients.forEach(ws => { if(!ws.isAlive) return ws.terminate(); ws.isAlive=false; try{ws.ping();}catch{} });
}, 30000);

server.listen(PORT, () => console.log("scorched relay listening on :"+PORT));
