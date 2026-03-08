const state = {
  token: "",
  user: null,
  room: null,
  pollHandle: null,
  ws: null,
  wsConnected: false,
  wsRetryCount: 0,
  wsRetryTimer: null,
  records: [],
  leaderboard: [],
  profile: null,
  lastResultVersion: 0,
  authRefreshPromise: null,
  deferredInstallPrompt: null,
};

const wechatLoginBtn = document.getElementById("wechatLoginBtn");
const mockLoginBtn = document.getElementById("mockLoginBtn");
const nicknameInput = document.getElementById("nicknameInput");
const loginStatus = document.getElementById("loginStatus");

const createRoomBtn = document.getElementById("createRoomBtn");
const quickMatchBtn = document.getElementById("quickMatchBtn");
const joinRoomInput = document.getElementById("joinRoomInput");
const joinRoomBtn = document.getElementById("joinRoomBtn");
const watchRoomBtn = document.getElementById("watchRoomBtn");
const leaveRoomBtn = document.getElementById("leaveRoomBtn");
const rematchBtn = document.getElementById("rematchBtn");
const roomStatus = document.getElementById("roomStatus");
const realtimeStatus = document.getElementById("realtimeStatus");

const boardEl = document.getElementById("board");
const gameStatus = document.getElementById("gameStatus");
const refreshRecordsBtn = document.getElementById("refreshRecordsBtn");
const recordsList = document.getElementById("recordsList");

const refreshLeaderboardBtn = document.getElementById("refreshLeaderboardBtn");
const leaderboardList = document.getElementById("leaderboardList");
const profileStatus = document.getElementById("profileStatus");

const installAppBtn = document.getElementById("installAppBtn");

function initBoard() {
  boardEl.innerHTML = "";
  for (let i = 0; i < 9; i += 1) {
    const btn = document.createElement("button");
    btn.className = "cell";
    btn.dataset.index = String(i);
    btn.addEventListener("click", () => onCellClick(i));
    boardEl.appendChild(btn);
  }
}

function setError(el, message) {
  el.classList.add("error");
  el.textContent = message;
}

function clearError(el) {
  el.classList.remove("error");
}

function setToken(token) {
  state.token = token || "";
  if (state.token) {
    localStorage.setItem("tictactoe_token", state.token);
  } else {
    localStorage.removeItem("tictactoe_token");
  }
}

function consumeAuthTokenFromUrl() {
  const url = new URL(window.location.href);
  const token = url.searchParams.get("auth_token");
  const authError = url.searchParams.get("auth_error");
  if (token) {
    setToken(token);
    url.searchParams.delete("auth_token");
  }
  if (authError) {
    setError(loginStatus, `微信登录失败: ${authError}`);
    url.searchParams.delete("auth_error");
  }
  if (token || authError) {
    const query = url.searchParams.toString();
    const next = `${url.pathname}${query ? `?${query}` : ""}${url.hash || ""}`;
    window.history.replaceState({}, "", next);
  }
}

function updateRealtimeStatus(text, connected) {
  realtimeStatus.textContent = `实时通道: ${text}`;
  realtimeStatus.classList.remove("connected", "disconnected");
  realtimeStatus.classList.add(connected ? "connected" : "disconnected");
}

async function refreshAuthToken() {
  if (!state.token) {
    return false;
  }
  if (state.authRefreshPromise) {
    return state.authRefreshPromise;
  }
  state.authRefreshPromise = (async () => {
    try {
      const resp = await fetch("/api/auth/refresh", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${state.token}`,
        },
      });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const data = await resp.json();
      setToken(data.token || "");
      return Boolean(data.token);
    } catch (_err) {
      setToken("");
      state.user = null;
      state.profile = null;
      return false;
    } finally {
      state.authRefreshPromise = null;
    }
  })();
  return state.authRefreshPromise;
}

async function api(path, options = {}, allowRefresh = true) {
  const headers = { "Content-Type": "application/json", ...(options.headers || {}) };
  if (state.token) {
    headers.Authorization = `Bearer ${state.token}`;
  }
  const resp = await fetch(path, {
    method: options.method || "GET",
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await resp.json().catch(() => ({}));
  if (resp.status === 401 && allowRefresh && state.token) {
    const ok = await refreshAuthToken();
    if (ok) {
      return api(path, options, false);
    }
  }
  if (!resp.ok) {
    const error = data.error || `HTTP ${resp.status}`;
    throw new Error(error);
  }
  return data;
}

function startWechatLogin() {
  window.location.href = "/api/auth/wechat/start";
}

async function fetchCurrentUser() {
  if (!state.token) {
    return false;
  }
  try {
    const result = await api("/api/auth/me");
    state.user = result.user;
    clearError(loginStatus);
    loginStatus.textContent = `已登录: ${state.user.nickname} (${state.user.id})`;
    await Promise.all([fetchRecords(), fetchProfile(), fetchLeaderboard()]);
    return true;
  } catch (err) {
    setToken("");
    state.user = null;
    state.profile = null;
    state.records = [];
    renderRecords();
    renderLeaderboard();
    setError(loginStatus, `登录状态失效: ${err.message}`);
    return false;
  }
}

async function loginByMock() {
  try {
    const nickname = nicknameInput.value.trim();
    const result = await api("/api/auth/wechat/mock", {
      method: "POST",
      body: { nickname },
    });
    setToken(result.token);
    state.user = result.user;
    clearError(loginStatus);
    loginStatus.textContent = `已登录: ${state.user.nickname} (${state.user.id})`;
    await Promise.all([fetchRecords(), fetchProfile(), fetchLeaderboard()]);
  } catch (err) {
    setError(loginStatus, `Mock 登录失败: ${err.message}`);
  }
}

async function loadWechatStatus() {
  try {
    const data = await api("/api/auth/wechat/status");
    mockLoginBtn.disabled = !data.allowMockLogin;
    if (!data.configured) {
      wechatLoginBtn.disabled = true;
      if (!state.user) {
        setError(loginStatus, "微信登录未配置，请先设置服务端 WECHAT_APP_ID / WECHAT_APP_SECRET。");
      }
      return;
    }
    wechatLoginBtn.disabled = false;
    if (!state.user) {
      clearError(loginStatus);
      loginStatus.textContent = `未登录（已配置微信登录，回调地址: ${data.redirectUri}）`;
    }
  } catch (err) {
    wechatLoginBtn.disabled = true;
    if (!state.user) {
      setError(loginStatus, `无法获取微信配置: ${err.message}`);
    }
  }
}

function outcomeText(record) {
  if (record.outcome === "win") return "胜";
  if (record.outcome === "lose") return "负";
  return "平";
}

function outcomeClass(record) {
  if (record.outcome === "win") return "outcome-win";
  if (record.outcome === "lose") return "outcome-lose";
  return "outcome-draw";
}

function formatTime(ms) {
  if (!ms) return "-";
  try {
    return new Date(ms).toLocaleString("zh-CN");
  } catch (_err) {
    return String(ms);
  }
}

function renderRecords() {
  recordsList.innerHTML = "";
  if (!state.user) {
    const li = document.createElement("li");
    li.className = "records-item";
    li.textContent = "登录后可查看战绩。";
    recordsList.appendChild(li);
    return;
  }
  if (!state.records.length) {
    const li = document.createElement("li");
    li.className = "records-item";
    li.textContent = "暂无战绩。";
    recordsList.appendChild(li);
    return;
  }
  state.records.forEach((record) => {
    const li = document.createElement("li");
    li.className = "records-item";
    li.innerHTML = [
      `<div><strong class="${outcomeClass(record)}">${outcomeText(record)}</strong> | 房间 ${record.roomId} | 第 ${record.round || 1} 局</div>`,
      `<small>${formatTime(record.finishedAt)} | 结果: ${record.status === "won" ? `胜者 ${record.winner}` : "平局"}</small>`,
    ].join("");
    recordsList.appendChild(li);
  });
}

function renderLeaderboard() {
  leaderboardList.innerHTML = "";
  if (!state.leaderboard.length) {
    const li = document.createElement("li");
    li.className = "records-item";
    li.textContent = "暂无排行数据。";
    leaderboardList.appendChild(li);
  } else {
    state.leaderboard.forEach((item, index) => {
      const li = document.createElement("li");
      li.className = "records-item";
      li.innerHTML = [
        `<div><strong>#${index + 1}</strong> ${item.nickname || item.userId}</div>`,
        `<small>分数 ${item.rating} | 场次 ${item.gamesPlayed} | 胜${item.wins} 负${item.losses} 平${item.draws}</small>`,
      ].join("");
      leaderboardList.appendChild(li);
    });
  }
  if (!state.user) {
    profileStatus.textContent = "未登录";
    return;
  }
  if (!state.profile) {
    profileStatus.textContent = "我的积分: 暂无";
    return;
  }
  profileStatus.textContent = `我的积分: ${state.profile.rating} | 场次 ${state.profile.gamesPlayed} | 胜${state.profile.wins} 负${state.profile.losses} 平${state.profile.draws}`;
}

async function fetchRecords() {
  if (!state.user) {
    state.records = [];
    renderRecords();
    return;
  }
  try {
    const result = await api("/api/records/me");
    state.records = Array.isArray(result.records) ? result.records : [];
    renderRecords();
  } catch (err) {
    state.records = [];
    renderRecords();
    setError(loginStatus, `获取战绩失败: ${err.message}`);
  }
}

async function fetchLeaderboard() {
  try {
    const result = await api("/api/leaderboard");
    state.leaderboard = Array.isArray(result.leaderboard) ? result.leaderboard : [];
    renderLeaderboard();
  } catch (err) {
    setError(profileStatus, `排行榜加载失败: ${err.message}`);
  }
}

async function fetchProfile() {
  if (!state.user) {
    state.profile = null;
    renderLeaderboard();
    return;
  }
  try {
    const result = await api("/api/profile/me");
    state.profile = result.rating || null;
    renderLeaderboard();
  } catch (err) {
    state.profile = null;
    setError(profileStatus, `个人积分加载失败: ${err.message}`);
  }
}

function stopPolling() {
  if (state.pollHandle) {
    clearInterval(state.pollHandle);
    state.pollHandle = null;
  }
}

function startPolling() {
  if (state.pollHandle || !state.room) {
    return;
  }
  state.pollHandle = setInterval(refreshRoom, 2000);
}

function stopWsReconnectTimer() {
  if (state.wsRetryTimer) {
    clearTimeout(state.wsRetryTimer);
    state.wsRetryTimer = null;
  }
}

function disconnectRealtime(resetRetry = true) {
  stopWsReconnectTimer();
  if (state.ws) {
    try {
      state.ws.close();
    } catch (_err) {
      // Ignore.
    }
  }
  state.ws = null;
  state.wsConnected = false;
  if (resetRetry) {
    state.wsRetryCount = 0;
  }
  updateRealtimeStatus("未连接", false);
}

function scheduleWsReconnect() {
  if (!state.room || !state.token || state.wsRetryTimer) {
    return;
  }
  const retry = Math.min(state.wsRetryCount, 5);
  const delayMs = Math.min(10000, 1000 * (2 ** retry));
  state.wsRetryCount += 1;
  state.wsRetryTimer = setTimeout(() => {
    state.wsRetryTimer = null;
    connectRealtime();
  }, delayMs);
}

function maybePullRecordsOnGameEnd(room) {
  if (!room) return;
  if (!(room.status === "won" || room.status === "draw")) return;
  if (room.version === state.lastResultVersion) return;
  state.lastResultVersion = room.version;
  fetchRecords();
  fetchProfile();
  fetchLeaderboard();
}

function connectRealtime() {
  if (!state.room || !state.token) {
    disconnectRealtime();
    return;
  }
  disconnectRealtime(false);
  const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const wsUrl = `${wsProtocol}//${window.location.host}/ws?roomId=${encodeURIComponent(
    state.room.roomId
  )}&token=${encodeURIComponent(state.token)}`;
  const ws = new WebSocket(wsUrl);
  state.ws = ws;
  updateRealtimeStatus("连接中", false);

  ws.addEventListener("open", () => {
    state.wsConnected = true;
    state.wsRetryCount = 0;
    updateRealtimeStatus("已连接", true);
    stopPolling();
  });

  ws.addEventListener("message", (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch (_err) {
      return;
    }
    if (message.type === "room:update" && message.room) {
      if (!state.room || state.room.roomId !== message.room.roomId) {
        return;
      }
      state.room = message.room;
      clearError(roomStatus);
      roomStatus.textContent = `当前房间: ${state.room.roomId}`;
      maybePullRecordsOnGameEnd(state.room);
      render();
      return;
    }
    if (message.type === "room:removed") {
      if (state.room && state.room.roomId === message.roomId) {
        state.room = null;
        disconnectRealtime();
        stopPolling();
        clearError(roomStatus);
        roomStatus.textContent = "房间已被移除";
        render();
      }
    }
  });

  ws.addEventListener("close", () => {
    state.wsConnected = false;
    updateRealtimeStatus("已断开，重连中", false);
    if (state.room) {
      startPolling();
      scheduleWsReconnect();
    }
  });

  ws.addEventListener("error", () => {
    state.wsConnected = false;
    updateRealtimeStatus("异常，重连中", false);
  });
}

async function createRoom() {
  if (!state.user) {
    setError(roomStatus, "请先登录");
    return;
  }
  try {
    const result = await api("/api/rooms", { method: "POST" });
    state.room = result.room;
    state.lastResultVersion = 0;
    clearError(roomStatus);
    roomStatus.textContent = `已创建房间: ${state.room.roomId}`;
    connectRealtime();
    startPolling();
    render();
  } catch (err) {
    setError(roomStatus, `创建失败: ${err.message}`);
  }
}

async function quickMatch() {
  if (!state.user) {
    setError(roomStatus, "请先登录");
    return;
  }
  try {
    const result = await api("/api/matchmaking/quick", { method: "POST" });
    state.room = result.room;
    state.lastResultVersion = 0;
    clearError(roomStatus);
    roomStatus.textContent = result.mode === "joined"
      ? `已匹配进入房间: ${state.room.roomId}`
      : `已创建匹配房间: ${state.room.roomId}`;
    connectRealtime();
    startPolling();
    render();
  } catch (err) {
    setError(roomStatus, `快速匹配失败: ${err.message}`);
  }
}

function roomIdInput() {
  return joinRoomInput.value.trim().toUpperCase();
}

async function joinRoom() {
  if (!state.user) {
    setError(roomStatus, "请先登录");
    return;
  }
  const roomId = roomIdInput();
  if (!roomId) {
    setError(roomStatus, "请输入房间号");
    return;
  }
  try {
    const result = await api(`/api/rooms/${roomId}/join`, { method: "POST" });
    state.room = result.room;
    state.lastResultVersion = 0;
    clearError(roomStatus);
    roomStatus.textContent = `已进入房间: ${state.room.roomId}`;
    connectRealtime();
    startPolling();
    render();
  } catch (err) {
    setError(roomStatus, `加入失败: ${err.message}`);
  }
}

async function watchRoom() {
  if (!state.user) {
    setError(roomStatus, "请先登录");
    return;
  }
  const roomId = roomIdInput();
  if (!roomId) {
    setError(roomStatus, "请输入房间号");
    return;
  }
  try {
    const result = await api(`/api/rooms/${roomId}/watch`, { method: "POST" });
    state.room = result.room;
    clearError(roomStatus);
    roomStatus.textContent = `观战房间: ${state.room.roomId}`;
    connectRealtime();
    startPolling();
    render();
  } catch (err) {
    setError(roomStatus, `观战失败: ${err.message}`);
  }
}

async function leaveRoom() {
  if (!state.user || !state.room) {
    return;
  }
  try {
    const result = await api(`/api/rooms/${state.room.roomId}/leave`, { method: "POST" });
    if (result.removed || !result.room) {
      state.room = null;
      stopPolling();
      disconnectRealtime();
      clearError(roomStatus);
      roomStatus.textContent = "已离开房间";
    } else {
      state.room = result.room;
      connectRealtime();
      startPolling();
    }
    render();
  } catch (err) {
    setError(roomStatus, `离开失败: ${err.message}`);
  }
}

async function rematch() {
  if (!state.user || !state.room) {
    return;
  }
  try {
    const result = await api(`/api/rooms/${state.room.roomId}/rematch`, { method: "POST" });
    state.room = result.room;
    state.lastResultVersion = 0;
    clearError(gameStatus);
    connectRealtime();
    startPolling();
    render();
  } catch (err) {
    setError(gameStatus, `再来一局失败: ${err.message}`);
  }
}

async function refreshRoom() {
  if (!state.room || !state.room.roomId) {
    return;
  }
  try {
    const result = await api(`/api/rooms/${state.room.roomId}`);
    state.room = result.room;
    maybePullRecordsOnGameEnd(state.room);
    clearError(roomStatus);
    roomStatus.textContent = `当前房间: ${state.room.roomId}`;
    render();
  } catch (err) {
    setError(roomStatus, `同步失败: ${err.message}`);
  }
}

async function onCellClick(index) {
  if (!state.user || !state.room) {
    return;
  }
  try {
    await api(`/api/rooms/${state.room.roomId}/move`, {
      method: "POST",
      body: {
        position: index,
        expectedVersion: state.room.version,
        actionId: `${Date.now()}_${index}`,
      },
    });
  } catch (err) {
    setError(gameStatus, err.message);
  }
}

function mySymbol(room) {
  if (!room || !state.user) return null;
  if (room.players.X && room.players.X.id === state.user.id) return "X";
  if (room.players.O && room.players.O.id === state.user.id) return "O";
  return null;
}

function statusText(room) {
  if (!room) return "等待开始";
  const me = mySymbol(room);
  const meLabel = me ? `你是 ${me}` : "你是观战者";
  const roundText = `第 ${room.round || 1} 局`;
  if (room.status === "waiting") return `${meLabel}，${roundText}，等待第 2 位玩家加入`;
  if (room.status === "playing") return `${meLabel}，${roundText}，当前回合: ${room.current}`;
  if (room.status === "draw") return `${meLabel}，${roundText}，平局`;
  if (room.status === "won") return `${meLabel}，${roundText}，胜者: ${room.winner}`;
  return meLabel;
}

function renderBoard(room) {
  const cells = boardEl.querySelectorAll(".cell");
  const me = mySymbol(room);
  const myTurn = room && room.status === "playing" && room.current === me;
  cells.forEach((el, i) => {
    const value = room ? room.board[i] : "";
    el.textContent = value;
    const occupied = value === "X" || value === "O";
    el.classList.toggle("occupied", occupied);
    el.disabled = !myTurn || occupied;
  });
}

function renderPlayers(room) {
  if (!room) {
    roomStatus.textContent = "未进入房间";
    return;
  }
  const px = room.players.X ? room.players.X.nickname : "-";
  const po = room.players.O ? room.players.O.nickname : "-";
  roomStatus.textContent = `当前房间: ${room.roomId} | X: ${px} | O: ${po}`;
}

function render() {
  clearError(gameStatus);
  gameStatus.textContent = statusText(state.room);
  leaveRoomBtn.disabled = !state.room;
  rematchBtn.disabled = !(
    state.room &&
    (state.room.status === "won" || state.room.status === "draw") &&
    state.room.players &&
    state.room.players.X &&
    state.room.players.O
  );
  refreshRecordsBtn.disabled = !state.user;
  renderPlayers(state.room);
  renderBoard(state.room);
  renderRecords();
  renderLeaderboard();
  if (!state.room) {
    disconnectRealtime();
    stopPolling();
  } else if (!state.wsConnected) {
    startPolling();
  }
}

function setupInstallFlow() {
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    state.deferredInstallPrompt = event;
    installAppBtn.hidden = false;
  });
  installAppBtn.addEventListener("click", async () => {
    if (!state.deferredInstallPrompt) {
      return;
    }
    state.deferredInstallPrompt.prompt();
    await state.deferredInstallPrompt.userChoice.catch(() => ({}));
    state.deferredInstallPrompt = null;
    installAppBtn.hidden = true;
  });
  window.addEventListener("appinstalled", () => {
    state.deferredInstallPrompt = null;
    installAppBtn.hidden = true;
  });
}

function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) {
    return;
  }
  navigator.serviceWorker.register("/sw.js").catch(() => {
    // Ignore registration failures in dev.
  });
}

wechatLoginBtn.addEventListener("click", startWechatLogin);
mockLoginBtn.addEventListener("click", loginByMock);
createRoomBtn.addEventListener("click", createRoom);
quickMatchBtn.addEventListener("click", quickMatch);
joinRoomBtn.addEventListener("click", joinRoom);
watchRoomBtn.addEventListener("click", watchRoom);
leaveRoomBtn.addEventListener("click", leaveRoom);
rematchBtn.addEventListener("click", rematch);
refreshRecordsBtn.addEventListener("click", fetchRecords);
refreshLeaderboardBtn.addEventListener("click", async () => {
  await Promise.all([fetchProfile(), fetchLeaderboard()]);
});

async function bootstrap() {
  consumeAuthTokenFromUrl();
  if (!state.token) {
    setToken(localStorage.getItem("tictactoe_token") || "");
  }
  initBoard();
  setupInstallFlow();
  registerServiceWorker();

  if (state.token) {
    await fetchCurrentUser();
  } else {
    renderRecords();
    renderLeaderboard();
  }
  await loadWechatStatus();
  await fetchLeaderboard();
  render();
}

bootstrap();
