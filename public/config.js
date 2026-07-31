// Runtime config. The fly.io relay URL is filled in after deploy.
window.SCORCHED_CONFIG = (function () {
  var host = location.hostname;
  var local = host === "localhost" || host === "127.0.0.1" || host === "";
  return {
    // Multiplayer relay (fly.io). Overridden to localhost during dev.
    serverUrl: local ? "ws://localhost:8080" : "wss://scorched-relay.fly.dev",
    version: "1.4.1",
  };
})();
