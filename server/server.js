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

/** rooms: code -> { players:[{id,name,color,ws,host,alive,slot}], started, turnPtr, wind, seed } */
const rooms = new Map();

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

function startGame(room){
  room.started = true;
  room.seed = (Math.random()*0xffffffff)>>>0;
  room.turnPtr = 0;
  room.wind = pickWind();
  room.players.forEach((p,i)=>{ p.alive=true; p.slot=i; });
  const players = room.players.map(p=>({id:p.id,name:p.name,color:p.color}));
  broadcast(room, { type:"start", seed:room.seed, players, turn:0, wind:room.wind });
}

wss.on("connection", (ws) => {
  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });
  let myRoom=null, me=null;

  ws.on("message", (data) => {
    let m; try { m = JSON.parse(data); } catch { return; }

    if (m.type === "join") {
      let rc = (m.room||"").toUpperCase();
      let room;
      if (rc && rooms.has(rc)) {
        room = rooms.get(rc);
        if (room.started) { send(ws,{type:"error",msg:"game already in progress"}); return; }
        if (room.players.length>=MAX_PLAYERS){ send(ws,{type:"error",msg:"room full"}); return; }
      } else {
        rc = rc && !rooms.has(rc) ? rc.slice(0,6) : code();
        room = { players:[], started:false, turnPtr:0, wind:0, seed:0 };
        rooms.set(rc, room);
      }
      me = { id:uid(), name:(m.name||"Tank").slice(0,12), color:COLORS[room.players.length%COLORS.length], ws, host:room.players.length===0, alive:true, slot:room.players.length };
      room.players.push(me); myRoom=room; ws._rc=rc;
      send(ws, { type:"joined", room:rc, id:me.id, host:me.host, players:roster(room), max:MAX_PLAYERS });
      broadcast(room, { type:"roster", players:roster(room) }, ws);
      broadcast(room, { type:"chat", system:true, text:`${me.name} joined` }, ws);
      return;
    }

    if (!myRoom || !me) return;

    if (m.type === "start") {
      if (!me.host || myRoom.started || myRoom.players.length<2) return;
      startGame(myRoom);
      return;
    }

    if (m.type === "chat") {
      const text = (typeof m.text==="string" ? m.text : "").trim().slice(0,200);
      if (!text) return;
      broadcast(myRoom, { type:"chat", id:me.id, name:me.name, color:me.color, text });
      return;
    }

    if (m.type === "fire") {
      // only the current player may fire; relay to others for animation
      if (!myRoom.started) return;
      if (myRoom.players[myRoom.turnPtr]?.id !== me.id) return;
      broadcast(myRoom, { type:"fire", by:me.id, angle:m.angle, power:m.power, weapon:m.weapon }, ws);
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
      // resolve next turn / game over
      if (aliveCount(myRoom) <= 1) {
        const winner = myRoom.players.find(p=>p.alive);
        broadcast(myRoom, { type:"gameover", winner:winner?winner.id:null, sync:m.sync });
        send(ws, { type:"gameover", winner:winner?winner.id:null, sync:m.sync });
        myRoom.started=false;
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
    if (!myRoom || !me) return;
    const idx = myRoom.players.indexOf(me);
    const wasCurrent = myRoom.started && myRoom.players[myRoom.turnPtr]?.id === me.id;
    if (idx>=0) myRoom.players.splice(idx,1);
    if (myRoom.players.length===0){ rooms.delete(ws._rc); return; }
    // reassign host
    if (me.host) myRoom.players[0].host = true;
    // fix turn pointer
    if (myRoom.turnPtr>=myRoom.players.length) myRoom.turnPtr=0;
    if (!myRoom.started){
      broadcast(myRoom, { type:"roster", players:roster(myRoom) });
      broadcast(myRoom, { type:"chat", system:true, text:`${me.name} left` });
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
