const state = {
  token: "",
  user: null,
  room: null,
  pollHandle: null,
  records: [],
  lastResultVersion: 0,
};

const wechatLoginBtn = document.getElementById("wechatLoginBtn");
const mockLoginBtn = document.getElementById("mockLoginBtn");
const nicknameInput = document.getElementById("nicknameInput");
const loginStatus = document.getElementById("loginStatus");

const createRoomBtn = document.getElementById("createRoomBtn");
const joinRoomInput = document.getElementById("joinRoomInput");
const joinRoomBtn = document.getElementById("joinRoomBtn");
const leaveRoomBtn = document.getElementById("leaveRoomBtn");
const rematchBtn = document.getElementById("rematchBtn");
const roomStatus = document.getElementById("roomStatus");

const boardEl = document.getElementById("board");
const gameStatus = document.getElementById("gameStatus");
const refreshRecordsBtn = document.getElementById("refreshRecordsBtn");
const recordsList = document.getElementById("recordsList");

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
    const next = `${url.pathname}${url.search ? `?${url.searchParams.toString()}` : ""}${url.hash || ""}`;
    window.history.replaceState({}, "", next);
  }
}

async function api(path, options = {}) {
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
    await fetchRecords();
    return true;
  } catch (err) {
    setToken("");
    state.user = null;
    state.records = [];
    renderRecords();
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
    await fetchRecords();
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
  if (record.outcome === "win") {
    return "胜";
  }
  if (record.outcome === "lose") {
    return "负";
  }
  return "平";
}

function outcomeClass(record) {
  if (record.outcome === "win") {
    return "outcome-win";
  }
  if (record.outcome === "lose") {
    return "outcome-lose";
  }
  return "outcome-draw";
}

function formatTime(ms) {
  if (!ms) {
    return "-";
  }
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
    startPolling();
    render();
  } catch (err) {
    setError(roomStatus, `创建失败: ${err.message}`);
  }
}

async function joinRoom() {
  if (!state.user) {
    setError(roomStatus, "请先登录");
    return;
  }
  const roomId = joinRoomInput.value.trim().toUpperCase();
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
    startPolling();
    render();
  } catch (err) {
    setError(roomStatus, `加入失败: ${err.message}`);
  }
}

async function leaveRoom() {
  if (!state.user || !state.room) {
    return;
  }
  try {
    const result = await api(`/api/rooms/${state.room.roomId}/leave`, { method: "POST" });
    stopPolling();
    if (result.removed || !result.room) {
      state.room = null;
      state.lastResultVersion = 0;
      clearError(roomStatus);
      roomStatus.textContent = "已离开房间";
    } else {
      state.room = result.room;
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
    if (
      state.room &&
      (state.room.status === "won" || state.room.status === "draw") &&
      state.room.version !== state.lastResultVersion
    ) {
      state.lastResultVersion = state.room.version;
      fetchRecords();
    }
    clearError(roomStatus);
    roomStatus.textContent = `当前房间: ${state.room.roomId}`;
    render();
  } catch (err) {
    setError(roomStatus, `同步失败: ${err.message}`);
    stopPolling();
  }
}

async function onCellClick(index) {
  if (!state.user || !state.room) {
    return;
  }
  try {
    await api(`/api/rooms/${state.room.roomId}/move`, {
      method: "POST",
      body: { position: index },
    });
    await refreshRoom();
  } catch (err) {
    setError(gameStatus, err.message);
  }
}

function mySymbol(room) {
  if (!room || !state.user) {
    return null;
  }
  if (room.players.X && room.players.X.id === state.user.id) {
    return "X";
  }
  if (room.players.O && room.players.O.id === state.user.id) {
    return "O";
  }
  return null;
}

function statusText(room) {
  if (!room) {
    return "等待开始";
  }
  const me = mySymbol(room);
  const meLabel = me ? `你是 ${me}` : "你是观战者";
  const roundText = `第 ${room.round || 1} 局`;
  if (room.status === "waiting") {
    return `${meLabel}，${roundText}，等待第 2 位玩家加入`;
  }
  if (room.status === "playing") {
    return `${meLabel}，${roundText}，当前回合: ${room.current}`;
  }
  if (room.status === "draw") {
    return `${meLabel}，${roundText}，平局`;
  }
  if (room.status === "won") {
    return `${meLabel}，${roundText}，胜者: ${room.winner}`;
  }
  return `${meLabel}`;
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
}

function startPolling() {
  stopPolling();
  state.pollHandle = setInterval(refreshRoom, 1000);
}

function stopPolling() {
  if (state.pollHandle) {
    clearInterval(state.pollHandle);
    state.pollHandle = null;
  }
}

wechatLoginBtn.addEventListener("click", startWechatLogin);
mockLoginBtn.addEventListener("click", loginByMock);
createRoomBtn.addEventListener("click", createRoom);
joinRoomBtn.addEventListener("click", joinRoom);
leaveRoomBtn.addEventListener("click", leaveRoom);
rematchBtn.addEventListener("click", rematch);
refreshRecordsBtn.addEventListener("click", fetchRecords);

async function bootstrap() {
  consumeAuthTokenFromUrl();
  if (!state.token) {
    setToken(localStorage.getItem("tictactoe_token") || "");
  }
  if (state.token) {
    await fetchCurrentUser();
  } else {
    renderRecords();
  }
  await loadWechatStatus();
  initBoard();
  render();
}

bootstrap();
