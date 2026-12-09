/*global UIkit, Vue, USER_ID, AUTH_TOKEN */

(() => {
  const notification = (config) =>
    UIkit.notification({
      pos: "top-right",
      timeout: 5000,
      ...config,
    });

  const alert = (message) =>
    notification({
      message,
      status: "danger",
    });

  const info = (message) =>
    notification({
      message,
      status: "success",
    });

  const fetchJson = (...args) =>
    fetch(...args)
      .then((res) =>
        res.ok
          ? res.status !== 204
            ? res.json()
            : null
          : res.text().then((text) => {
              throw new Error(text);
            })
      )
      .catch((err) => {
        alert(err.message);
      });

  const wsProtocol = location.protocol === "https:" ? "wss" : "ws";
  const wsUrl = `${wsProtocol}://${location.host}/?sessionId=${encodeURIComponent(AUTH_TOKEN)}`;

  new Vue({
    el: "#app",
    data: {
      desc: "",
      activeTimers: [],
      oldTimers: [],
      ws: null,
    },
    methods: {
      createTimer() {
        const description = this.desc;
        this.desc = "";
        fetchJson("/api/timers", {
          method: "post",
          headers: {
            "Content-Type": "application/json",
            "x-session-id": AUTH_TOKEN,
          },
          body: JSON.stringify({ description }),
        }).then(({ id }) => {
          info(`Created new timer "${description}" [${id}]`);
        });
      },
      stopTimer(id) {
        fetchJson(`/api/timers/${id}/stop`, {
          method: "post",
          headers: { "x-session-id": AUTH_TOKEN },
        }).then(() => {
          info(`Stopped the timer [${id}]`);
        });
      },
      logout() {
        fetchJson("/logout", {
          headers: { "x-session-id": AUTH_TOKEN },
        }).then(() => {
          location.reload();
        });
      },
      handleMessage(event) {
        const message = JSON.parse(event.data);

        if (message.type === "all_timers") {
          this.activeTimers = message.timers.filter((t) => t.isActive);
          this.oldTimers = message.timers.filter((t) => !t.isActive);
        } else if (message.type === "active_timers") {
          this.activeTimers = message.timers;
        }
      },
      formatTime(ts) {
        return new Date(ts).toTimeString().split(" ")[0];
      },
      formatDuration(d) {
        d = Math.floor(d / 1000);
        const s = d % 60;
        d = Math.floor(d / 60);
        const m = d % 60;
        const h = Math.floor(d / 60);
        return [h > 0 ? h : null, m, s]
          .filter((x) => x !== null)
          .map((x) => (x < 10 ? "0" : "") + x)
          .join(":");
      },
    },
    created() {
      const ws = new WebSocket(wsUrl);
      ws.addEventListener("message", (event) => this.handleMessage(event));
      ws.addEventListener("error", () => alert("WebSocket error"));
      this.ws = ws;
    },
  });
})();
