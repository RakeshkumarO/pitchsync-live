const offlineCacheKey = "krikbuzz.offline-score";
const mutedUsersKey = "krikbuzz.muted-users";

function readOfflineSnapshot() {
  try {
    const cached = JSON.parse(localStorage.getItem(offlineCacheKey) || "null");
    return cached?.match && Array.isArray(cached.balls) ? cached : null;
  } catch {
    return null;
  }
}

function readMutedUsers() {
  try {
    return new Map(JSON.parse(localStorage.getItem(mutedUsersKey) || "[]"));
  } catch {
    return new Map();
  }
}

const initialOfflineSnapshot = readOfflineSnapshot();
let matchId = new URLSearchParams(location.search).get("matchId") || initialOfflineSnapshot?.match?.id || "demo";
const tokenKey = "krikbuzz.token";
const userKey = "krikbuzz.user";
const state = {
  token: localStorage.getItem(tokenKey),
  user: readStoredUser(),
  socket: null,
  socketRetry: null,
  loadRetry: null,
  refreshInterval: null,
  dashboardActive: false,
  balls: [],
  matches: [],
  offlineSnapshot: initialOfflineSnapshot,
  matchSearch: "",
  mutedUsers: readMutedUsers(),
  lastLiveUpdate: null,
  chatMessageIds: new Set(),
  scoreSnapshotOnly: false,
  noMatchAvailable: false,
  cachedOfflineResponse: false,
  matchName: "",
  selectedBucket: null,
  currentOver: 1,
  currentInnings: 1,
  authMode: "login",
  resetToken: null,
  pendingAssistantQuestion: null,
  assistantBusy: false,
  installPrompt: null,
  pushEnabled: false,
  pushSubscription: null,
  pushKey: null,
  pushInitialization: null,
  serviceWorkerRegistration: null
};

const $ = (selector, scope = document) => scope.querySelector(selector);
const $$ = (selector, scope = document) => [...scope.querySelectorAll(selector)];

function readStoredUser() {
  try {
    return JSON.parse(localStorage.getItem(userKey) || "null");
  } catch {
    return null;
  }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"
  })[character]);
}

function renderMatchSelector(matches = state.matches) {
  state.matches = matches;
  const select = $("#match-select");
  const search = state.matchSearch.trim().toLowerCase();
  const filtered = matches.filter((match) =>
    `${match.name} ${match.teams.join(" ")} ${match.status}`.toLowerCase().includes(search));
  select.replaceChildren();
  if (!filtered.length) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "No matches found";
    select.append(option);
    select.disabled = true;
    return;
  }
  for (const match of filtered) {
    const option = document.createElement("option");
    option.value = match.id;
    option.textContent = `${match.name || match.teams.join(" vs ")} · ${match.status.toUpperCase()}`;
    select.append(option);
  }
  select.disabled = matches.length < 2;
  if (filtered.some((match) => match.id === matchId)) select.value = matchId;
  else if (!search) select.value = matches[0]?.id || "";
}

function persistOfflineSnapshot(match) {
  const snapshot = { match, balls: state.balls, updatedAt: new Date().toISOString() };
  state.offlineSnapshot = snapshot;
  try {
    localStorage.setItem(offlineCacheKey, JSON.stringify(snapshot));
  } catch (error) {
    console.error("Could not store the offline score:", error);
  }
}

function matchUpdateTime(match) {
  if (match.lastUpdated) return Date.parse(match.lastUpdated);
  if ((state.cachedOfflineResponse || !navigator.onLine) && state.offlineSnapshot?.match?.id === match.id) {
    return Date.parse(state.offlineSnapshot.updatedAt) || null;
  }
  return Date.now();
}

function switchMatch(selectedMatchId) {
  if (!selectedMatchId || selectedMatchId === matchId ||
      !state.matches.some((match) => match.id === selectedMatchId)) return;
  matchId = selectedMatchId;
  const nextUrl = new URL(location.href);
  nextUrl.searchParams.set("matchId", matchId);
  history.replaceState(null, "", nextUrl.href);
  if (state.pushSubscription && state.user) {
    void api("/api/push/subscribe", {
      method: "POST",
      body: JSON.stringify({ matchId, subscription: state.pushSubscription.toJSON() })
    }).catch((error) => toast(error.message, true));
  }
  state.balls = [];
  state.lastLiveUpdate = null;
  state.selectedBucket = null;
  state.chatMessageIds.clear();
  $("#chat-window").innerHTML = '<div class="chat-welcome">Keep it about the cricket. Be kind, be a fan.</div>';
  $("#scorecard-panel").classList.add("hidden");
  $("#load-more").setAttribute("aria-expanded", "false");
  void loadBalls();
}

function toast(message, error = false) {
  const element = $("#toast");
  element.textContent = message;
  element.classList.toggle("error", error);
  element.classList.remove("hidden");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => element.classList.add("hidden"), 3200);
}

async function api(path, options = {}) {
  const headers = { "content-type": "application/json", ...options.headers };
  if (state.token) headers.authorization = `Bearer ${state.token}`;
  const response = await fetch(path, { ...options, headers });
  if (response.headers.get("x-pitchsync-offline") === "true") {
    state.cachedOfflineResponse = true;
    setConnection("offline");
  } else if (response.ok) {
    state.cachedOfflineResponse = false;
  }
  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error("The server returned an invalid response.");
  }
  if (!response.ok) {
    if (response.status === 401 && state.token) signOut(false);
    throw new Error(result.error || `Request failed (${response.status}).`);
  }
  return result;
}

function setConnection(status) {
  if (status === true) status = "live";
  else if (status === false) status = navigator.onLine ? "reconnecting" : "offline";
  if ((status === "connecting" || status === "reconnecting") &&
      (!navigator.onLine || state.cachedOfflineResponse)) status = "offline";
  if (status === "live") state.cachedOfflineResponse = false;
  const label = $("#connection-label");
  const labels = {
    connecting: "CONNECTING",
    live: "LIVE CONNECTION",
    reconnecting: "RECONNECTING",
    offline: "OFFLINE",
    "no-match": "NO MATCH",
    paused: "PAUSED"
  };
  label.textContent = labels[status] || labels.reconnecting;
  label.parentElement.classList.toggle("offline", status !== "live");
  label.parentElement.classList.toggle("is-offline", status === "offline");
  const banner = $("#connection-banner");
  const messages = {
    connecting: "Connecting to the live match feed…",
    reconnecting: "Live connection interrupted. Reconnecting…",
    offline: "You’re offline. The score is from your last update; live updates will resume when you reconnect.",
    "no-match": "No match is available from the current feed. We’ll check again shortly."
  };
  const message = messages[status];
  banner.classList.toggle("hidden", !message);
  if (message) {
    const lastUpdated = state.lastLiveUpdate
      ? ` Last update: ${new Date(state.lastLiveUpdate).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.`
      : "";
    banner.textContent = `${message}${status === "offline" || status === "reconnecting" ? lastUpdated : ""}`;
  }
}

function saveSession(token, user) {
  state.token = token;
  state.user = user;
  localStorage.setItem(tokenKey, token);
  localStorage.setItem(userKey, JSON.stringify(user));
  renderUser();
}

function isSignedIn() {
  return Boolean(state.token && state.user);
}

function stopLiveUpdates() {
  state.dashboardActive = false;
  clearTimeout(state.socketRetry);
  clearTimeout(state.loadRetry);
  clearInterval(state.refreshInterval);
  state.socketRetry = null;
  state.loadRetry = null;
  state.refreshInterval = null;
  if (state.socket) {
    const socket = state.socket;
    state.socket = null;
    socket.close();
  }
  setConnection("paused");
}

function renderUser() {
  const signedIn = isSignedIn();
  $("#landing-page").classList.toggle("hidden", signedIn);
  $("#dashboard").classList.toggle("hidden", !signedIn);
  $("#assistant-launcher").classList.toggle("hidden", !signedIn);
  $("#auth-open").classList.toggle("hidden", signedIn);
  $("#user-menu").classList.toggle("hidden", !signedIn);
  if (signedIn) {
    $("#user-name").textContent = state.user.name;
    $("#user-avatar").textContent = state.user.name.trim().slice(0, 1).toUpperCase();
  } else {
    if (!$("#assistant-panel").hidden) closeAssistant(false);
    if (state.dashboardActive) stopLiveUpdates();
  }
  $("#chat-hint").textContent = signedIn
    ? "Keep it about the cricket · 5 messages / 10 sec"
    : "Sign in to join the conversation · 5 messages / 10 sec";
  $("#assistant-auth-note").textContent = signedIn
    ? "Ask anything about the match."
    : "Sign in once to ask about the match.";
  $("#admin-card").classList.toggle("hidden", state.user?.role !== "admin");
  if (signedIn) void initializePush();
  const predictionMessage = $("#prediction-message");
  if (!state.user) predictionMessage.textContent = "Sign in to make your prediction.";
  else if (!state.selectedBucket) predictionMessage.textContent = "Make your call before the first ball.";
  updatePredictionLock();
  if (signedIn && !state.dashboardActive) {
    state.dashboardActive = true;
    const cached = state.offlineSnapshot;
    if (cached?.match?.id === matchId) {
      state.balls = cached.balls.slice(0, 60).sort((a, b) => b.seq - a.seq);
      state.lastLiveUpdate = Date.parse(cached.updatedAt) || null;
      applyScore(cached.match);
      renderBallFeed();
    }
    state.refreshInterval = setInterval(() => void refreshMatch(), 60_000);
    void loadBalls();
  }
}

function signOut(showToast = true) {
  state.token = null;
  state.user = null;
  localStorage.removeItem(tokenKey);
  localStorage.removeItem(userKey);
  renderUser();
  if (showToast) toast("You’re signed out.");
}

function formatBall(ball) {
  const eventLabel = ball.event === "wicket"
    ? "WICKET"
    : ball.event === "wide"
      ? "WIDE"
      : ball.event === "no-ball"
        ? "NO BALL"
        : ball.event === "four"
          ? "FOUR"
          : ball.event === "six"
            ? "SIX"
            : ball.runs === 0
              ? "DOT BALL"
              : `${ball.runs} ${ball.runs === 1 ? "RUN" : "RUNS"}`;
  const isHighlight = ball.event === "four" || ball.event === "six";
  const resultClass = ball.event === "wicket" ? "out" : isHighlight ? "highlight" : "";
  const result = ball.event === "wicket" ? "OUT" : ball.event === "wide" ? "Wd" : ball.event === "no-ball" ? "Nb" : ball.runs;
  const mark = ball.event === "wicket" ? "✕" : ball.event === "six" ? "6" : ball.event === "four" ? "4" : "•";
  return `<article class="delivery-row" data-seq="${ball.seq}">
    <div class="delivery-over">${ball.over_number}.${ball.ball_number}</div>
    <div class="delivery-copy">
      <div class="delivery-event"><span class="event-mark">${mark}</span>${eventLabel} <span>·</span> ${escapeHtml(ball.batter)}</div>
      <div class="delivery-commentary">${escapeHtml(ball.commentary || "Commentary is on its way…")}</div>
    </div>
    <div class="delivery-runs ${resultClass}">${result}</div>
  </article>`;
}

function renderBallFeed() {
  const feed = $("#ball-feed");
  if (!state.balls.length) {
    const message = state.noMatchAvailable
      ? "No match is currently available. The app will check again shortly."
      : state.scoreSnapshotOnly
        ? "This API plan provides score snapshots, not ball-by-ball deliveries."
        : "Setting the field. First delivery is coming up.";
    feed.innerHTML = `<div class="empty-state"><span class="empty-ball">●</span><span>${message}</span></div>`;
    $("#feed-label").textContent = state.noMatchAvailable ? "NO MATCH AVAILABLE" : state.scoreSnapshotOnly ? "SNAPSHOT FEED" : "WAITING FOR FIRST BALL";
    $("#over-strip").classList.add("hidden");
    return;
  }
  feed.innerHTML = state.balls.slice(0, 12).map(formatBall).join("");
  const latest = state.balls[0];
  $("#feed-label").textContent = `${state.balls.length} DELIVER${state.balls.length === 1 ? "Y" : "IES"}`;
  renderOverStrip(latest.over_number, latest.innings);
}

function renderOverStrip(over, innings) {
  const element = $("#over-strip");
  const balls = state.balls.filter((ball) => ball.over_number === over && ball.innings === innings).slice().reverse();
  if (!balls.length) {
    element.classList.add("hidden");
    return;
  }
  element.classList.remove("hidden");
  const chips = balls.map((ball) => {
    const cls = ball.event === "wicket" ? "wicket" : ball.event === "four" || ball.event === "six" ? "boundary" : !ball.legal ? "extra" : "";
    const text = ball.event === "wicket" ? "W" : ball.event === "wide" ? "Wd" : ball.event === "no-ball" ? "Nb" : ball.runs;
    return `<span class="ball-chip ${cls}" title="${escapeHtml(ball.event)}">${text}</span>`;
  }).join("");
  element.innerHTML = `<span class="over-label">OVER ${over}</span>${chips}`;
}

function applyScore(match) {
  const { score, teams: matchTeams, currentInnings } = match;
  state.scoreSnapshotOnly = match.dataMode === "score-snapshot";
  state.noMatchAvailable = false;
  state.matchName = match.name || `${matchTeams[0]} vs ${matchTeams[1]}`;
  state.currentInnings = currentInnings;
  state.currentOver = Math.floor(score.legalBalls / 6) + 1;
  const battingName = match.battingTeam || matchTeams[(currentInnings - 1) % 2];
  const bowlingName = match.bowlingTeam || matchTeams[currentInnings % 2];
  const statusLabel = match.status === "live" ? "LIVE NOW" : match.status === "completed" ? "MATCH COMPLETE" : "UPCOMING";
  $(".live-pill").innerHTML = `<span></span> ${statusLabel}`;
  $("#match-format").textContent = match.format || "CRICKET";
  $("#match-name").textContent = state.matchName;
  $("#score-source-label").textContent = state.scoreSnapshotOnly ? "SCORE SNAPSHOTS" : "BALL BY BALL";
  $("#batting-team").textContent = battingName.toUpperCase();
  $("#bowling-team").textContent = bowlingName.toUpperCase();
  $(".team-home .team-crest span").textContent = battingName.slice(0, 2).toUpperCase();
  $(".team-away .team-crest span").textContent = bowlingName.slice(0, 2).toUpperCase();
  $("#score-value").innerHTML = `${score.runs}<span>/${score.wickets}</span>`;
  $("#overs-value").textContent = score.overs;
  $("#run-rate").textContent = Number(score.runRate).toFixed(2);
  $("#innings-label").innerHTML = `${ordinal(currentInnings)} INNINGS <span>·</span> ${escapeHtml(battingName).toUpperCase()}`;
  $("#live-summary").textContent = score.legalBalls
    ? `${score.wickets} wicket${score.wickets === 1 ? "" : "s"} down after ${score.overs} overs`
    : "The match is underway";
  $("#target-note").textContent = state.scoreSnapshotOnly
    ? `Snapshot updated ${new Date(match.lastUpdated).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
    : currentInnings > 1 ? `${ordinal(currentInnings)} innings · play is on.` : "A fresh innings. Every run counts.";
  const updateTime = match.lastUpdated ? Date.parse(match.lastUpdated) : state.lastLiveUpdate;
  $("#last-updated").textContent = updateTime
    ? `Updated ${new Date(updateTime).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
    : "Waiting for score data";
  if (state.scoreSnapshotOnly) renderBallFeed();
  $("#prediction-over").textContent = state.currentOver;
  updatePredictionLock();
}

function ordinal(value) {
  if (value % 100 >= 11 && value % 100 <= 13) return `${value}TH`;
  return `${value}${({ 1: "ST", 2: "ND", 3: "RD" })[value % 10] || "TH"}`;
}

function updatePredictionLock() {
  const locked = state.balls.some((ball) => ball.innings === state.currentInnings && ball.over_number === state.currentOver);
  const options = $$(".bucket-button");
  for (const option of options) option.disabled = state.scoreSnapshotOnly || locked || !state.user;
  $("#prediction-submit").disabled = state.scoreSnapshotOnly || locked || !state.user || !state.selectedBucket;
  $("#prediction-lock").textContent = state.scoreSnapshotOnly ? "BALL DATA REQUIRED" : locked ? "OVER IN PROGRESS" : "LOCKS AT FIRST BALL";
  if (state.scoreSnapshotOnly) $("#prediction-message").textContent = "Predictions need ball-by-ball data; this API plan only supplies score snapshots.";
  else if (locked) $("#prediction-message").textContent = "This over has started. Next call is yours.";
}

function addBall(ball) {
  if (state.balls.some((current) => current.seq === ball.seq)) return;
  const previousInnings = state.currentInnings;
  state.balls.unshift(ball);
  state.lastLiveUpdate = Date.now();
  state.balls.sort((left, right) => right.seq - left.seq);
  state.balls = state.balls.slice(0, 60);
  renderBallFeed();
  if (ball.innings !== previousInnings) state.selectedBucket = null;
  void refreshMatch();
  void refreshLeaderboard();
  if (ball.event === "wicket") toast(`Wicket! ${ball.batter} is out.`);
}

function handleSocketMessage(event) {
  let message;
  try {
    message = JSON.parse(event.data);
  } catch {
    return;
  }
  if (message.type === "ball") addBall(message);
  if (message.type === "score") void refreshMatch();
  if (message.type === "commentary") {
    const row = $(`.delivery-row[data-seq="${message.seq}"] .delivery-commentary`);
    if (row) row.textContent = message.commentary;
  }
  if (message.type === "chat") addChatMessage(message.message);
  if (message.type === "chat_reactions") updateChatReactions(message.messageId, message.reactions);
  if (message.type === "chat_moderation") {
    const element = $$(".chat-message", $("#chat-window")).find((item) => item.dataset.messageId === message.messageId);
    if (element) {
      const status = $(".chat-moderation", element);
      status.textContent = "Reported · under review";
      status.hidden = false;
    }
  }
  if (message.type === "innings_end") {
    toast(message.completed ? "Match complete." : `Innings ${message.innings} complete.`);
    void refreshMatch();
    if (!$("#scorecard-panel").classList.contains("hidden")) void loadScorecard();
  }
  if (message.type === "innings_summary" && !$("#scorecard-panel").classList.contains("hidden")) {
    void loadScorecard();
  }
}

function connectSocket(lastSeq) {
  if (!isSignedIn()) return;
  if (state.socket) {
    const previous = state.socket;
    state.socket = null;
    previous.close();
  }
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(`${protocol}//${location.host}/ws?matchId=${encodeURIComponent(matchId)}&since=${lastSeq}`);
  state.socket = socket;
  socket.addEventListener("open", () => {
    if (state.socket === socket && isSignedIn()) setConnection("live");
  });
  socket.addEventListener("message", (event) => {
    if (state.socket === socket && isSignedIn()) handleSocketMessage(event);
  });
  socket.addEventListener("close", () => {
    if (state.socket !== socket) return;
    state.socket = null;
    setConnection(navigator.onLine ? "reconnecting" : "offline");
    clearTimeout(state.socketRetry);
    if (isSignedIn()) {
      const retryDelay = navigator.onLine ? 1500 : 10_000;
      state.socketRetry = setTimeout(() => connectSocket(state.balls[0]?.seq || lastSeq), retryDelay);
    }
  });
  socket.addEventListener("error", () => socket.close());
}

async function refreshMatch() {
  if (!isSignedIn()) return;
  try {
    const { matches } = await api("/api/matches");
    if (!isSignedIn()) return;
    renderMatchSelector(matches);
    const match = matches.find((item) => item.id === matchId);
    if (match) {
      state.lastLiveUpdate = matchUpdateTime(match);
      applyScore(match);
      if (navigator.onLine && !state.cachedOfflineResponse) persistOfflineSnapshot(match);
    }
    else if (matches[0] && matches[0].id !== matchId) await loadBalls();
  } catch (error) {
    toast(error.message, true);
  }
}

async function loadBalls() {
  if (!isSignedIn()) return;
  clearTimeout(state.loadRetry);
  state.loadRetry = null;
  setConnection("connecting");
  try {
    const { matches } = await api("/api/matches");
    if (!isSignedIn()) return;
    renderMatchSelector(matches);
    const match = matches.find((item) => item.id === matchId) || matches[0];
    if (!match) {
      state.balls = [];
      state.scoreSnapshotOnly = false;
      state.noMatchAvailable = true;
      state.lastLiveUpdate = null;
      renderBallFeed();
      $("#score-value").innerHTML = "—<span>/—</span>";
      $("#overs-value").textContent = "0.0";
      $("#run-rate").textContent = "0.00";
      $("#live-summary").textContent = "No current match is available from the score provider.";
      $("#last-updated").textContent = "No score data available";
      setConnection("no-match");
      state.loadRetry = setTimeout(() => void loadBalls(), 60_000);
      return;
    }
    const changedMatch = match.id !== matchId;
    if (changedMatch) {
      if (state.socket) {
        const previous = state.socket;
        state.socket = null;
        previous.close();
      }
      state.balls = [];
      state.lastLiveUpdate = null;
      state.selectedBucket = null;
      state.chatMessageIds.clear();
      $("#chat-window").innerHTML = '<div class="chat-welcome">Keep it about the cricket. Be kind, be a fan.</div>';
      matchId = match.id;
      const nextUrl = new URL(location.href);
      nextUrl.searchParams.set("matchId", matchId);
      history.replaceState(null, "", nextUrl.href);
      if (state.pushSubscription && state.user) {
        void api("/api/push/subscribe", {
          method: "POST",
          body: JSON.stringify({ matchId, subscription: state.pushSubscription.toJSON() })
        }).catch((error) => toast(error.message, true));
      }
      renderMatchSelector(matches);
    }
    state.lastLiveUpdate = matchUpdateTime(match);
    applyScore(match);
    const { balls } = await api(`/api/matches/${matchId}/balls?since=0`);
    if (!isSignedIn()) return;
    state.balls = balls.sort((a, b) => b.seq - a.seq).slice(0, 60);
    state.lastLiveUpdate = matchUpdateTime(match);
    applyScore(match);
    renderBallFeed();
    if (navigator.onLine && !state.cachedOfflineResponse) persistOfflineSnapshot(match);
    connectSocket(state.balls[0]?.seq || 0);
    void refreshLeaderboard();
    void loadChatHistory();
  } catch (error) {
    if (!isSignedIn()) return;
    setConnection(navigator.onLine ? "reconnecting" : "offline");
    toast(error.message, true);
    state.loadRetry = setTimeout(() => void loadBalls(), 2500);
  }
}

async function refreshLeaderboard() {
  try {
    const { leaderboard } = await api(`/api/matches/${matchId}/leaderboard`);
    const list = $("#leaderboard-list");
    if (!leaderboard.length) {
      list.innerHTML = '<div class="leaderboard-empty">No points yet. Make the first call.</div>';
      return;
    }
    list.innerHTML = leaderboard.map((row) => `
      <div class="leaderboard-row">
        <span class="rank-number ${row.rank === 1 ? "first" : ""}">${String(row.rank).padStart(2, "0")}</span>
        <span class="rank-name">${escapeHtml(row.name)}</span>
        <span class="rank-points">${row.points}<small>PTS</small></span>
      </div>`).join("");
  } catch (error) {
    $("#leaderboard-list").innerHTML = `<div class="leaderboard-empty">${escapeHtml(error.message)}</div>`;
  }
}

function addChatMessage(message) {
  if (state.chatMessageIds.has(message.id)) return;
  if (state.mutedUsers.has(message.userId)) return;
  state.chatMessageIds.add(message.id);
  const chat = $("#chat-window");
  const welcome = $(".chat-welcome", chat);
  if (welcome) welcome.remove();
  const element = document.createElement("article");
  element.className = "chat-message";
  element.dataset.messageId = message.id;
  element.dataset.userId = message.userId;
  const time = new Date(message.createdAt);
  element.innerHTML = `<div class="chat-message-top"><strong>${escapeHtml(message.name)}</strong><time>${time.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time></div><p></p>`;
  $("p", element).textContent = message.text;
  const status = document.createElement("span");
  status.className = "chat-moderation";
  status.textContent = message.moderationStatus === "under_review" ? "Reported · under review" : "";
  status.hidden = !status.textContent;
  element.append(status);
  const tools = document.createElement("div");
  tools.className = "chat-message-tools";
  const counts = new Map((message.reactions || []).map((reaction) => [reaction.reaction, reaction]));
  for (const reaction of ["👏", "🔥", "❤️", "😂"]) {
    const current = counts.get(reaction);
    const button = document.createElement("button");
    button.type = "button";
    button.className = `chat-action${current?.selected ? " selected" : ""}`;
    button.dataset.reaction = reaction;
    button.setAttribute("aria-label", `${reaction} reaction, ${current?.count || 0} total`);
    button.textContent = `${reaction}${current?.count ? ` ${current.count}` : ""}`;
    button.addEventListener("click", () => void toggleChatReaction(message.id, reaction));
    tools.append(button);
  }
  if (state.user && message.userId !== state.user.id) {
    const report = document.createElement("button");
    report.type = "button";
    report.className = "chat-action";
    report.textContent = "Report";
    report.addEventListener("click", () => void reportChatMessage(message.id));
    const mute = document.createElement("button");
    mute.type = "button";
    mute.className = "chat-action";
    mute.textContent = "Mute fan";
    mute.addEventListener("click", () => muteFan(message.userId, message.name));
    tools.append(report, mute);
  }
  element.append(tools);
  chat.append(element);
  chat.scrollTop = chat.scrollHeight;
}

async function toggleChatReaction(messageId, reaction) {
  if (!state.user) return openAuth();
  try {
    const result = await api(`/api/matches/${matchId}/chat/${encodeURIComponent(messageId)}/reactions`, {
      method: "POST",
      body: JSON.stringify({ reaction })
    });
    updateChatReactions(messageId, result.reactions);
  } catch (error) {
    toast(error.message, true);
  }
}

function updateChatReactions(messageId, reactions) {
  const message = $$(".chat-message", $("#chat-window")).find((item) => item.dataset.messageId === messageId);
  if (!message) return;
  const byReaction = new Map(reactions.map((reaction) => [reaction.reaction, reaction]));
  $$(".chat-action[data-reaction]", message).forEach((button) => {
    const current = byReaction.get(button.dataset.reaction);
    button.classList.toggle("selected", Boolean(current?.selected));
    button.textContent = `${button.dataset.reaction}${current?.count ? ` ${current.count}` : ""}`;
    button.setAttribute("aria-label", `${button.dataset.reaction} reaction, ${current?.count || 0} total`);
  });
}

async function reportChatMessage(messageId) {
  if (!state.user) return openAuth();
  const reason = window.prompt("Why are you reporting this message?", "Inappropriate content");
  if (!reason?.trim()) return;
  try {
    await api(`/api/matches/${matchId}/chat/${encodeURIComponent(messageId)}/report`, {
      method: "POST",
      body: JSON.stringify({ reason: reason.trim() })
    });
    const message = $$(".chat-message", $("#chat-window")).find((item) => item.dataset.messageId === messageId);
    const status = $(".chat-moderation", message);
    status.textContent = "Reported · under review";
    status.hidden = false;
    toast("Report sent to the moderators.");
  } catch (error) {
    toast(error.message, true);
  }
}

function muteFan(userId, name) {
  state.mutedUsers.set(userId, name);
  localStorage.setItem(mutedUsersKey, JSON.stringify([...state.mutedUsers]));
  $$(".chat-message").filter((message) => message.dataset.userId === userId).forEach((message) => {
    state.chatMessageIds.delete(message.dataset.messageId);
    message.remove();
  });
  renderMutedUsers();
  toast(`${name} muted on this device.`);
}

function renderMutedUsers() {
  const container = $("#muted-users");
  container.innerHTML = [...state.mutedUsers].map(([userId, name]) =>
    `<span class="muted-user">${escapeHtml(name)} <button class="chat-action" type="button" data-unmute="${escapeHtml(userId)}">Unmute</button></span>`
  ).join("");
  $$("[data-unmute]", container).forEach((button) => button.addEventListener("click", () => {
    state.mutedUsers.delete(button.dataset.unmute);
    localStorage.setItem(mutedUsersKey, JSON.stringify([...state.mutedUsers]));
    renderMutedUsers();
    void loadChatHistory();
  }));
}

async function loadChatHistory() {
  try {
    const { messages } = await api(`/api/matches/${matchId}/chat`);
    messages.forEach(addChatMessage);
  } catch (error) {
    toast(error.message, true);
  }
}

function scorecardTable(headers, rows) {
  return `<div class="scorecard-table-wrap"><table class="scorecard-table"><thead><tr>${headers.map((header) => `<th scope="col">${header}</th>`).join("")}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
}

function renderScorecard(scorecard) {
  const content = $("#scorecard-content");
  if (!scorecard.detailsAvailable) {
    const innings = scorecard.innings.map((row) => `
      <article class="scorecard-innings">
        <div class="scorecard-innings-top"><h3>${escapeHtml(ordinal(row.innings))} innings · ${escapeHtml(row.team)}</h3><strong>${row.runs}/${row.wickets}</strong></div>
        <p class="scorecard-note">${escapeHtml(row.overs)} overs · CRR ${Number(row.runRate).toFixed(2)}</p>
      </article>`).join("");
    content.innerHTML = `<p class="scorecard-unavailable">${escapeHtml(scorecard.unavailableReason)}</p>${innings}`;
    return;
  }
  if (!scorecard.innings.length) {
    content.innerHTML = '<div class="empty-state">No innings have started yet.</div>';
    return;
  }
  content.innerHTML = scorecard.innings.map((innings) => {
    const battingRows = innings.batting.map((player) => [
      `${player.name}${player.dismissed ? " · out" : " · not out"}`,
      player.runs, player.balls, player.fours, player.sixes, player.strikeRate.toFixed(2)
    ]);
    const bowlingRows = innings.bowling.map((player) => [
      player.name, player.overs, player.maidens, player.runs, player.wickets, player.economy.toFixed(2)
    ]);
    const partnerships = innings.partnerships.map((partnership) =>
      `<li>${partnership.complete ? `Wicket ${partnership.wicket}` : "Current partnership"}: ${partnership.runs} runs from ${partnership.balls} balls${partnership.batters.length ? ` · ${escapeHtml(partnership.batters.join(" & "))}` : ""}</li>`
    ).join("");
    const falls = innings.fallOfWickets.map((fall) =>
      `${fall.wicket}-${fall.score} (${fall.batter}, ${fall.over})`
    ).join(" · ");
    const highlights = innings.summary?.highlights?.length
      ? `<ol class="scorecard-highlights">${innings.summary.highlights.map((highlight) => `<li>${escapeHtml(highlight)}</li>`).join("")}</ol>`
      : '<p class="scorecard-note">Three innings highlights will appear when this innings ends.</p>';
    return `<article class="scorecard-innings">
      <div class="scorecard-innings-top"><h3>${escapeHtml(ordinal(innings.innings))} innings · ${escapeHtml(innings.team)}</h3><strong>${innings.runs}/${innings.wickets}</strong></div>
      <div class="scorecard-meta"><span>${escapeHtml(innings.overs)} overs</span><span>CRR ${Number(innings.runRate).toFixed(2)}</span><span>Extras ${innings.extras}</span></div>
      <h4 class="scorecard-section-title">Batting</h4>
      ${battingRows.length ? scorecardTable(["Batter", "R", "B", "4s", "6s", "SR"], battingRows) : '<p class="scorecard-note">No deliveries recorded.</p>'}
      <h4 class="scorecard-section-title">Bowling</h4>
      ${bowlingRows.length ? scorecardTable(["Bowler", "O", "M", "R", "W", "Econ"], bowlingRows) : '<p class="scorecard-note">No bowling figures recorded.</p>'}
      <h4 class="scorecard-section-title">Partnerships</h4>
      <ul class="scorecard-highlights">${partnerships || "<li>No partnerships recorded.</li>"}</ul>
      <h4 class="scorecard-section-title">Fall of wickets</h4>
      <p class="scorecard-note">${escapeHtml(falls || "No wickets have fallen.")}</p>
      <h4 class="scorecard-section-title">Innings highlights</h4>
      ${highlights}
      ${innings.summary ? `<p class="scorecard-note">Summary source: ${escapeHtml(innings.summary.source)}</p>` : ""}
    </article>`;
  }).join("");
}

async function loadScorecard() {
  $("#scorecard-content").innerHTML = '<div class="empty-state">Loading innings details…</div>';
  try {
    const scorecard = await api(`/api/matches/${matchId}/scorecard`);
    renderScorecard(scorecard);
  } catch (error) {
    $("#scorecard-content").innerHTML = `<div class="empty-state">${escapeHtml(error.message)}</div>`;
  }
}

function openAuth(mode = "login") {
  setAuthMode(mode);
  $("#auth-dialog").showModal();
}

function openAssistant() {
  const panel = $("#assistant-panel");
  panel.hidden = false;
  panel.setAttribute("aria-hidden", "false");
  $("#assistant-launcher").setAttribute("aria-expanded", "true");
  $("#ask-input").focus();
}

function closeAssistant(returnFocus = true) {
  const panel = $("#assistant-panel");
  panel.hidden = true;
  panel.setAttribute("aria-hidden", "true");
  $("#assistant-launcher").setAttribute("aria-expanded", "false");
  if (returnFocus) $("#assistant-launcher").focus();
}

function setAuthMode(mode) {
  state.authMode = mode;
  const accountMode = mode === "login" || mode === "signup";
  $("#auth-switch").classList.toggle("hidden", !accountMode);
  $("#auth-form").classList.toggle("hidden", !accountMode);
  $("#forgot-form").classList.toggle("hidden", mode !== "forgot");
  $("#reset-form").classList.toggle("hidden", mode !== "reset");
  $$(".auth-switch-button").forEach((button) => {
    const active = button.dataset.authMode === mode;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  });
  const signup = mode === "signup";
  $("#auth-name-field").classList.toggle("hidden", !signup);
  $("input", $("#auth-name-field")).required = signup;
  $("#auth-confirm-field").classList.toggle("hidden", !signup);
  $("#auth-confirm-password").required = signup;
  $("#auth-password").autocomplete = signup ? "new-password" : "current-password";
  $("#forgot-password-link").classList.toggle("hidden", mode !== "login");
  const titles = {
    login: "Get in the <em>game.</em>",
    signup: "Join the <em>stands.</em>",
    forgot: "Reset your <em>password.</em>",
    reset: "Choose a <em>new password.</em>"
  };
  const descriptions = {
    login: "Sign in with the email address you used to create your account.",
    signup: "Create your fan account to predict, chat and climb the leaderboard.",
    forgot: "We’ll email a secure, one-time reset link if an account matches.",
    reset: "Choose a new password for your PitchSync Live account."
  };
  $("#auth-title").innerHTML = titles[mode];
  $("#auth-description").textContent = descriptions[mode];
  $("#auth-error").classList.add("hidden");
  $("#reset-error").classList.add("hidden");
  $("#forgot-feedback").classList.add("hidden");
  $("#forgot-feedback").classList.remove("auth-error");
  $("#reset-feedback").classList.add("hidden");
  $$(".password-toggle").forEach((button) => {
    const input = document.getElementById(button.dataset.passwordTarget);
    input.type = "password";
    button.textContent = "Show";
    button.setAttribute("aria-pressed", "false");
    button.setAttribute("aria-label", button.dataset.showLabel);
  });
}

$("#auth-open").addEventListener("click", () => openAuth());
$("#landing-signin").addEventListener("click", () => openAuth("login"));
$("#landing-signup").addEventListener("click", () => openAuth("signup"));
$("#landing-watch").addEventListener("click", () => openAuth("signup"));
$("#logout-button").addEventListener("click", () => signOut());
$("#assistant-launcher").addEventListener("click", openAssistant);
$("#assistant-close").addEventListener("click", () => closeAssistant());
window.addEventListener("offline", () => {
  if (isSignedIn()) setConnection("offline");
});
window.addEventListener("online", () => {
  if (!isSignedIn()) return;
  clearTimeout(state.socketRetry);
  state.socketRetry = null;
  void loadBalls();
});
$$(".password-toggle").forEach((button) => button.addEventListener("click", () => {
  const input = document.getElementById(button.dataset.passwordTarget);
  const visible = input.type === "password";
  input.type = visible ? "text" : "password";
  button.textContent = visible ? "Hide" : "Show";
  button.setAttribute("aria-pressed", String(visible));
  button.setAttribute("aria-label", visible ? button.dataset.hideLabel : button.dataset.showLabel);
}));
$("#forgot-password-link").addEventListener("click", () => {
  $("#forgot-form input[name=email]").value = $("#auth-form input[name=email]").value;
  setAuthMode("forgot");
});
$$("[data-auth-mode='login']").filter((button) => !button.classList.contains("auth-switch-button"))
  .forEach((button) => button.addEventListener("click", () => setAuthMode("login")));
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !$("#assistant-panel").hidden && !$("#auth-dialog").open) {
    closeAssistant();
  }
});
$$(".auth-switch-button").forEach((button) => button.addEventListener("click", () => setAuthMode(button.dataset.authMode)));
$("#auth-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const formElement = event.currentTarget;
  const form = new FormData(formElement);
  const payload = { email: form.get("email"), password: form.get("password") };
  if (state.authMode === "signup") {
    if (payload.password !== form.get("confirmPassword")) {
      $("#auth-error").textContent = "The passwords do not match.";
      $("#auth-error").classList.remove("hidden");
      $("#auth-confirm-password").focus();
      return;
    }
    payload.name = form.get("name");
  }
  const endpoint = state.authMode === "signup" ? "/api/auth/signup" : "/api/auth/login";
  const submit = $("#auth-submit");
  submit.disabled = true;
  try {
    const result = await api(endpoint, { method: "POST", body: JSON.stringify(payload), headers: {} });
    saveSession(result.token, result.user);
    $("#auth-dialog").close();
    formElement.reset();
    setAuthMode("login");
    toast(`Welcome to the stands, ${result.user.name}.`);
    await refreshLeaderboard();
    if (state.pendingAssistantQuestion) {
      const question = state.pendingAssistantQuestion;
      state.pendingAssistantQuestion = null;
      await askQuestion(question);
    }
  } catch (error) {
    $("#auth-error").textContent = error.message;
    $("#auth-error").classList.remove("hidden");
  } finally {
    submit.disabled = false;
  }
});
$("#forgot-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const email = new FormData(form).get("email");
  const submit = $("button[type=submit]", form);
  const feedback = $("#forgot-feedback");
  submit.disabled = true;
  feedback.classList.add("hidden");
  feedback.classList.remove("auth-error");
  try {
    const result = await api("/api/auth/forgot-password", {
      method: "POST",
      body: JSON.stringify({ email }),
      headers: {}
    });
    feedback.textContent = result.message;
    feedback.classList.remove("hidden");
  } catch (error) {
    feedback.textContent = error.message;
    feedback.classList.remove("hidden");
    feedback.classList.add("auth-error");
  } finally {
    submit.disabled = false;
  }
});
$("#reset-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const values = new FormData(form);
  if (values.get("password") !== values.get("confirmPassword")) {
    $("#reset-error").textContent = "The passwords do not match.";
    $("#reset-error").classList.remove("hidden");
    $("#reset-confirm-password").focus();
    return;
  }
  if (!state.resetToken) {
    $("#reset-error").textContent = "This reset link is invalid or expired. Request a new one.";
    $("#reset-error").classList.remove("hidden");
    return;
  }
  const submit = $("button[type=submit]", form);
  submit.disabled = true;
  $("#reset-error").classList.add("hidden");
  try {
    await api("/api/auth/reset-password", {
      method: "POST",
      body: JSON.stringify({ token: state.resetToken, password: values.get("password") }),
      headers: {}
    });
    state.resetToken = null;
    signOut(false);
    $("#auth-dialog").close();
    form.reset();
    setAuthMode("login");
    toast("Password updated. Sign in with your new password.");
  } catch (error) {
    $("#reset-error").textContent = error.message;
    $("#reset-error").classList.remove("hidden");
  } finally {
    submit.disabled = false;
  }
});
function openPasswordResetFromHash() {
  const token = new URLSearchParams(location.hash.slice(1)).get("reset");
  if (!token) return;
  state.resetToken = token;
  history.replaceState(null, "", `${location.pathname}${location.search}`);
  openAuth("reset");
}
window.addEventListener("hashchange", openPasswordResetFromHash);

$$(".fan-tab").forEach((tab) => tab.addEventListener("click", () => {
  $$(".fan-tab").forEach((button) => {
    const active = button === tab;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  });
  $$(".tab-panel").forEach((panel) => panel.classList.toggle("hidden", panel.id !== tab.dataset.panel));
  if (tab.dataset.panel === "leaderboard-panel") void refreshLeaderboard();
}));

$$(".bucket-button").forEach((button) => button.addEventListener("click", () => {
  if (!state.user) {
    openAuth();
    return;
  }
  if (button.disabled) return;
  state.selectedBucket = button.dataset.bucket;
  $$(".bucket-button").forEach((option) => option.classList.toggle("selected", option === button));
  $("#prediction-message").textContent = `You’re calling ${button.dataset.bucket} runs this over.`;
  $("#prediction-submit").disabled = false;
}));

$("#prediction-submit").addEventListener("click", async () => {
  if (!state.user) return openAuth();
  if (!state.selectedBucket) return toast("Choose a run range first.", true);
  try {
    await api(`/api/matches/${matchId}/predictions`, {
      method: "POST",
      body: JSON.stringify({ innings: state.currentInnings, over: state.currentOver, bucket: state.selectedBucket })
    });
    $("#prediction-message").textContent = `Locked in: ${state.selectedBucket} runs for over ${state.currentOver}.`;
    $("#prediction-submit").disabled = true;
    $$(".bucket-button").forEach((button) => { button.disabled = true; });
    toast("Prediction locked. Let’s see what the over brings.");
  } catch (error) {
    toast(error.message, true);
  }
});

$("#chat-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!state.user) return openAuth();
  const input = $("#chat-input");
  const text = input.value.trim();
  if (!text) return;
  const submit = $("button", event.currentTarget);
  submit.disabled = true;
  try {
    const { message } = await api(`/api/matches/${matchId}/chat`, {
      method: "POST",
      body: JSON.stringify({ text })
    });
    addChatMessage(message);
    input.value = "";
  } catch (error) {
    toast(error.message, true);
  } finally {
    submit.disabled = false;
  }
});

function addAssistantMessage(role, text, extraClass = "") {
  const message = document.createElement("article");
  message.className = `assistant-message assistant-message--${role}${extraClass ? ` ${extraClass}` : ""}`;
  const label = document.createElement("span");
  label.className = "assistant-message-label";
  label.textContent = role === "user" ? "YOU" : "PITCHSYNC AI";
  const body = document.createElement("p");
  body.className = "assistant-message-text";
  body.textContent = text;
  message.append(label, body);
  $("#assistant-messages").append(message);
  $("#assistant-thread").scrollTop = $("#assistant-thread").scrollHeight;
  return message;
}

async function askQuestion(question) {
  if (!state.user) {
    state.pendingAssistantQuestion = question;
    openAuth();
    return;
  }
  if (state.assistantBusy) return;
  state.assistantBusy = true;
  $("#assistant-welcome").hidden = true;
  const submit = $("#assistant-send");
  submit.disabled = true;
  addAssistantMessage("user", question);
  const answer = addAssistantMessage("assistant", "Checking the scorebook…", "is-loading");
  try {
    const result = await api(`/api/matches/${matchId}/ask`, {
      method: "POST",
      body: JSON.stringify({ question })
    });
    $(".assistant-message-text", answer).textContent = result.answer;
    answer.classList.remove("is-loading");
  } catch (error) {
    $(".assistant-message-text", answer).textContent = error.message;
    answer.classList.remove("is-loading");
    answer.classList.add("is-error");
  } finally {
    state.assistantBusy = false;
    submit.disabled = false;
    $("#ask-input").focus();
  }
}

$("#ask-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = $("#ask-input");
  const question = input.value.trim();
  if (!question) return;
  await askQuestion(question);
  input.value = "";
});
$$(".assistant-suggestion").forEach((button) => button.addEventListener("click", () => {
  void askQuestion(button.dataset.question);
}));

$("#simulate-button").addEventListener("click", async () => {
  try {
    await api(`/api/matches/${matchId}/simulate`, { method: "POST", body: "{}" });
  } catch (error) {
    toast(error.message, true);
  }
});

$("#share-button").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(location.href);
    toast("Match link copied.");
  } catch {
    toast("Copy this match URL from your browser.", true);
  }
});

$("#match-search").addEventListener("input", (event) => {
  state.matchSearch = event.currentTarget.value;
  renderMatchSelector();
});
$("#match-select").addEventListener("change", (event) => switchMatch(event.currentTarget.value));
$("#load-more").addEventListener("click", () => {
  $("#scorecard-panel").classList.remove("hidden");
  $("#load-more").setAttribute("aria-expanded", "true");
  void loadScorecard();
});
$("#scorecard-close").addEventListener("click", () => {
  $("#scorecard-panel").classList.add("hidden");
  $("#load-more").setAttribute("aria-expanded", "false");
  $("#load-more").focus();
});
$("#muted-users-toggle").addEventListener("click", (event) => {
  const container = $("#muted-users");
  const expanded = event.currentTarget.getAttribute("aria-expanded") !== "true";
  event.currentTarget.setAttribute("aria-expanded", String(expanded));
  container.classList.toggle("hidden", !expanded);
  if (expanded) renderMutedUsers();
});

window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  state.installPrompt = event;
  $("#install-app").classList.remove("hidden");
});
window.addEventListener("appinstalled", () => {
  state.installPrompt = null;
  $("#install-app").classList.add("hidden");
  toast("PitchSync Live has been installed.");
});
$("#install-app").addEventListener("click", async () => {
  if (!state.installPrompt) return;
  await state.installPrompt.prompt();
  await state.installPrompt.userChoice;
  state.installPrompt = null;
  $("#install-app").classList.add("hidden");
});

function decodeApplicationServerKey(key) {
  const padded = key.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(key.length / 4) * 4, "=");
  return Uint8Array.from(atob(padded), (character) => character.charCodeAt(0));
}

function initializePush() {
  if (!("serviceWorker" in navigator) || !("PushManager" in window) ||
      !("Notification" in window) || !isSecureContext) return Promise.resolve();
  if (state.pushInitialization) return state.pushInitialization;
  state.pushInitialization = (async () => {
    try {
      const response = await fetch("/api/push/vapid-public-key");
      const settings = await response.json();
      if (!response.ok) throw new Error(settings.error || "Could not load push notification settings.");
      if (!settings.enabled || !settings.publicKey) return;
      state.pushEnabled = true;
      state.pushKey = settings.publicKey;
      state.serviceWorkerRegistration ||= await navigator.serviceWorker.ready;
      state.pushSubscription = await state.serviceWorkerRegistration.pushManager.getSubscription();
      $("#notify-toggle").classList.remove("hidden");
      $("#notify-toggle").textContent = state.pushSubscription ? "Alerts on" : "Alerts";
      if (state.pushSubscription && state.user) {
        await api("/api/push/subscribe", {
          method: "POST",
          body: JSON.stringify({ matchId, subscription: state.pushSubscription.toJSON() })
        });
      }
    } catch (error) {
      console.error("Push notifications could not be initialized:", error.message);
    }
  })();
  return state.pushInitialization.finally(() => { state.pushInitialization = null; });
}

$("#notify-toggle").addEventListener("click", async () => {
  if (!state.user) return openAuth();
  try {
    state.serviceWorkerRegistration ||= await navigator.serviceWorker.ready;
    state.pushSubscription = await state.serviceWorkerRegistration.pushManager.getSubscription();
    if (state.pushSubscription) {
      await api("/api/push/unsubscribe", {
        method: "POST",
        body: JSON.stringify({ endpoint: state.pushSubscription.endpoint })
      });
      await state.pushSubscription.unsubscribe();
      state.pushSubscription = null;
      $("#notify-toggle").textContent = "Alerts";
      toast("Match alerts turned off.");
      return;
    }
    const permission = await Notification.requestPermission();
    if (permission !== "granted") throw new Error("Allow notifications in your browser settings to receive match alerts.");
    state.pushSubscription = await state.serviceWorkerRegistration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: decodeApplicationServerKey(state.pushKey)
    });
    await api("/api/push/subscribe", {
      method: "POST",
      body: JSON.stringify({ matchId, subscription: state.pushSubscription.toJSON() })
    });
    $("#notify-toggle").textContent = "Alerts on";
    toast("Wicket and innings alerts are enabled for this match.");
  } catch (error) {
    toast(error.message, true);
  }
});

const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
if (!SpeechRecognition) {
  $("#ask-mic").disabled = true;
  $("#ask-mic").title = "Voice input is not supported by this browser.";
} else {
  $("#ask-mic").addEventListener("click", () => {
    const recognition = new SpeechRecognition();
    recognition.lang = navigator.language || "en-US";
    recognition.interimResults = false;
    recognition.onresult = (event) => {
      $("#ask-input").value = event.results[0][0].transcript;
      $("#ask-input").focus();
    };
    recognition.onerror = (event) => toast(`Voice input failed: ${event.error}.`, true);
    try {
      recognition.start();
    } catch (error) {
      toast(`Voice input could not start: ${error.message}`, true);
    }
  });
}

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/service-worker.js")
    .then((registration) => {
      state.serviceWorkerRegistration = registration;
      return initializePush();
    })
    .catch((error) => console.error("Service worker registration failed:", error.message));
}

renderUser();
renderMutedUsers();
openPasswordResetFromHash();
