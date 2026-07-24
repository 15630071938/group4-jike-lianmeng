// ─── Auth Guard ───
const token = sessionStorage.getItem("token");
const user = JSON.parse(sessionStorage.getItem("user") || "null");
if (!token || !user) { window.location.href = "/login"; }

// ─── State ───
let ws = null;
let currentConv = null;
let heartbeatTimer = null;
let reconnectTimer = null;
let reconnectAttempts = 0;
const MAX_RECONNECT = 5;
const msgCache = {}; // convId -> innerHTML
const pendingMsgs = {}; // clientMsgId -> {content, convId, retries}
const RECONNECT_BASE = 1000;
const friendIds = new Set(); // 好友 ID 集合，用于快速判断
let lastMsgDate = null; // 日期分隔线状态
let unreadJumpCount = 0; // 回到底部未读计数

// ─── Emoji Data ───
const EMOJIS = [
    "😀","😃","😄","😁","😆","😅","🤣","😂",
    "🙂","😊","😇","😍","🤩","😘","😜","🤪",
    "😎","🤓","😏","😒","😞","😢","😭","😤",
    "😡","🤬","😱","😰","😴","🤒","🤕","🥳",
    "👍","👎","👏","🙌","💪","🤝","🙏","✌️",
    "❤️","🧡","💛","💚","💙","💜","🖤","🤍",
    "🎉","🎊","🔥","⭐","💯","✅","❌","💡",
    "🐱","🐶","🐼","🐨","🌹","🌸","☀️","🌈",
];

// ─── Sticker State ───
let stickerCache = [];
let ctxMenuTarget = null; // 右键菜单目标 {msgId, imageUrl}

// ─── DOM helpers ───
const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);
const timeFmt = (iso) => {
    if (!iso) return "";
    const d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    const pad = (n) => String(n).padStart(2, "0");
    const now = new Date();
    const diff = Math.floor((now - d) / 1000);
    if (diff < 60) return "刚刚";
    if (diff < 3600) return Math.floor(diff / 60) + "分钟前";
    const t = pad(d.getHours()) + ":" + pad(d.getMinutes());
    if (d.toDateString() === now.toDateString()) return t;
    const yesterday = new Date(now); yesterday.setDate(yesterday.getDate() - 1);
    if (d.toDateString() === yesterday.toDateString()) return "昨天 " + t;
    return (d.getMonth() + 1) + "/" + d.getDate() + " " + t;
};

let lastMsgSender = null, lastMsgTime = null;
function shouldMerge(senderId, createdTime) {
    if (!lastMsgSender || lastMsgSender !== senderId) return false;
    if (!lastMsgTime) return false;
    const diff = Math.abs(new Date(createdTime) - new Date(lastMsgTime));
    return diff < 60000; // 1分钟内合并
}

// 日期分隔线标签
function getDateLabel(isoStr) {
    const d = new Date(isoStr); if (isNaN(d.getTime())) return "";
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const msgDay = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const diff = Math.floor((today - msgDay) / 86400000);
    if (diff === 0) return "今天";
    if (diff === 1) return "昨天";
    const y = d.getFullYear(), m = d.getMonth() + 1, day = d.getDate();
    return y + "年" + m + "月" + day + "日";
}

// 插入日期分隔线
function insertDateSep(parent, isoStr) {
    const label = getDateLabel(isoStr);
    if (!label || label === lastMsgDate) return;
    lastMsgDate = label;
    const sep = document.createElement("div");
    sep.className = "msg-date-sep";
    sep.textContent = label;
    parent.appendChild(sep);
}

// 从当前 DOM 恢复 lastMsgDate（缓存加载后调用，避免新消息重复日期线）
function restoreLastDate() {
    const seps = document.querySelectorAll("#messageList .msg-date-sep");
    lastMsgDate = seps.length > 0 ? seps[seps.length - 1].textContent : null;
}

// 移除 appendMore 后交界处重复的日期分隔线
function removeDupDateSep() {
    const seps = document.querySelectorAll("#messageList .msg-date-sep");
    for (let i = 1; i < seps.length; i++) {
        if (seps[i].textContent === seps[i - 1].textContent) {
            seps[i - 1].remove(); // 移除上面那个（旧 fragment 里的），保留下面的
            return;
        }
    }
}

// Markdown 渲染
function renderMarkdown(text) {
    let html = escapeHtml(text);
    html = html.replace(/(https?:\/\/[^\s<>"]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');
    html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/\*(.+?)\*/g, '<em>$1</em>');
    html = html.replace(/`([^`]+)`/g, '<code>$1</code>');
    return html;
}

// 跳到底部
function jumpToBottom() {
    const ml = $("#messageList");
    ml.scrollTo({top: ml.scrollHeight, behavior: 'smooth'});
    unreadJumpCount = 0;
    updateJumpBadge();
}
function updateJumpBadge() {
    const btn = $("#jumpBottom");
    if (!btn) return;
    if (unreadJumpCount > 0) {
        btn.style.display = "flex";
        const badge = btn.querySelector(".badge");
        if (badge) { badge.textContent = unreadJumpCount > 99 ? "99+" : unreadJumpCount; badge.style.display = "inline-flex"; }
    } else {
        btn.style.display = "none";
        const badge = btn.querySelector(".badge");
        if (badge) badge.style.display = "none";
    }
}

// 桌面通知
function notifyMsg(title, body) {
    if (document.hidden && Notification.permission === "granted") {
        new Notification(title, { body, icon: "/static/favicon.ico" });
    }
}
// 请求通知权限
try { if (Notification.permission === "default") Notification.requestPermission(); } catch(e) {}

// 新消息提示音
function playSound() {
    try {
        const ctx = new (window.AudioContext || window.webkitAudioContext)();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.connect(gain); gain.connect(ctx.destination);
        osc.type = "sine"; gain.gain.setValueAtTime(.15, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(.001, ctx.currentTime + .3);
        osc.frequency.setValueAtTime(880, ctx.currentTime);
        osc.frequency.setValueAtTime(1100, ctx.currentTime + .1);
        osc.start(ctx.currentTime); osc.stop(ctx.currentTime + .3);
    } catch(e) {}
}
const apiHeaders = () => ({
    "Content-Type": "application/json",
    "Authorization": "Bearer " + token,
});

// ─── Init ───
document.addEventListener("DOMContentLoaded", () => {
    setUserAvatar(user.avatar_url, user.display_name[0]);
    $("#myName").textContent = user.display_name;
    // 从服务器实时取心情
    fetch("/api/auth/me", { headers: apiHeaders() }).then(r => r.json()).then(b => {
        if (b.data) {
            user.status_text = b.data.status_text || "";
            $("#myStatus").textContent = b.data.status_text || "😊";
        }
    });
    // 恢复上次的状态
    const savedStatus = localStorage.getItem("myStatus") || "online";
    myStatus = savedStatus;
    setMyStatus(savedStatus);

    // 点击心情切换
    const moods = ["😊","😄","😎","🤔","😴","😤","🥳","😢","😍","🤩","😜","🙃","😇","🤒","😱","💪","❤️","🔥","💯","✨"];
    $("#myStatus").addEventListener("click", () => {
        const picker = document.getElementById("moodPicker");
        if (!picker.children.length) {
            picker.innerHTML = moods.map(m => `<span>${m}</span>`).join("");
        }
        picker.style.display = picker.style.display === "none" ? "grid" : "none";
    });
    document.getElementById("moodPicker")?.addEventListener("click", async (e) => {
        if (e.target.tagName !== "SPAN") return;
        const mood = e.target.textContent;
        $("#myStatus").textContent = mood;
        document.getElementById("moodPicker").style.display = "none";
        try {
            await fetch("/api/auth/me/status", { method: "POST", headers: apiHeaders(), body: JSON.stringify({ status_text: mood }) });
            user.status_text = mood;
            if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ event: "mood.change", mood }));
        } catch(e) {}
    });
    document.addEventListener("click", (e) => {
        if (!e.target.closest("#myStatus") && !e.target.closest("#moodPicker")) {
            const p = document.getElementById("moodPicker");
            if (p) p.style.display = "none";
        }
    });

    // 点击状态灯切换在线/忙碌/离线
    $("#myOnlineDot").addEventListener("click", () => {
        const next = { online: "busy", busy: "away", away: "online" };
        setMyStatus(next[myStatus] || "online");
    });

    connectWS();
    bindEvents();
    // WebSocket 连上后再加载（在线状态才准确）
    setTimeout(() => {
        loadConversations();
        loadFriendRequests();
        loadFriendList();
    }, 300);
});

// 柔和纯色头像
const AVATAR_COLORS = ['#6b7db3','#8b7e9b','#7b9e8b','#9b8b7e','#7b8b9e','#8b9b7e','#9e7b8b','#7e9b8b'];
function getAvatarColor(str) {
    if (!str) return AVATAR_COLORS[0];
    let hash = 0;
    for (let i=0;i<str.length;i++) hash = str.charCodeAt(i)+((hash<<5)-hash);
    return AVATAR_COLORS[Math.abs(hash)%AVATAR_COLORS.length];
}

function avatarImg(url, fallback, w, h, br, uid) {
    if (!url) return `<span style="width:${w}px;height:${h}px;border-radius:${br};background:${getAvatarColor(uid||fallback)};color:#fff;display:inline-flex;align-items:center;justify-content:center;font-weight:700;font-size:${Math.floor(w*0.4)}px;flex-shrink:0">${escapeHtml(fallback||'?')}</span>`;
    return `<img src="${url}" width="${w}" height="${h}" style="border-radius:${br};object-fit:cover;flex-shrink:0" alt="${escapeHtml(fallback||'')}">`;
}
function setUserAvatar(url, fallback) { $("#myAvatar").innerHTML = avatarImg(url, fallback, 36, 36, '50%', user.id); }
function setConvAvatar(url, fallback) { $("#convAvatar").innerHTML = avatarImg(url, fallback, 38, 38, '10px', currentConv||'room'); }
function setMemberAvatar(el, url, fallback) { el.innerHTML = avatarImg(url, fallback, 32, 32, '50%', fallback); }

// ─── WebSocket ───
function connectWS() {
    if (ws && ws.readyState === WebSocket.OPEN) return;

    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const url = proto + "//" + location.host + "/ws?token=" + encodeURIComponent(token);
    ws = new WebSocket(url);

    ws.onopen = () => {
        reconnectAttempts = 0;
        startHeartbeat();
        // 延迟广播当前状态，等 connect 的 online 先发出
        setTimeout(() => {
            if (myStatus !== "online" && ws?.readyState === WebSocket.OPEN)
                ws.send(JSON.stringify({ event: "status.change", status: myStatus }));
        }, 500);
    };

    ws.onmessage = (e) => {
        try {
            const msg = JSON.parse(e.data);
            handleWSEvent(msg.event, msg.data);
        } catch {}
    };

    ws.onclose = () => {
        stopHeartbeat();
        ws = null;
        const dot = document.getElementById("myOnlineDot");
        if (dot) { dot.className = "online-dot"; }
        if (reconnectAttempts < MAX_RECONNECT) {
            const delay = Math.min(RECONNECT_BASE * Math.pow(2, reconnectAttempts), 30000);
            reconnectAttempts++;
            reconnectTimer = setTimeout(connectWS, delay);
        }
    };

    ws.onerror = () => {
        ws?.close();
    };
}

function startHeartbeat() {
    stopHeartbeat();
    heartbeatTimer = setInterval(() => {
        try { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ event: "heartbeat" })); } catch {}
    }, 30000);
}

function stopHeartbeat() {
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
}

function handleWSEvent(event, data) {
    switch (event) {
        case "message.new":
            onNewMessage(data);
            // 收到新消息时清除该用户的输入状态
            clearTyping(data.sender_id);
            break;
        case "message.recalled":
            onMessageRecalled(data);
            break;
        case "user.status":
            onUserStatus(data);
            break;
        case "status.change":
            onStatusChange(data);
            break;
        case "mood.change":
            onMoodChange(data);
            break;
        case "friend.request":
            onFriendRequest(data);
            break;
        case "friend.accepted":
            onFriendAccepted(data);
            break;
        case "friend.deleted":
            onFriendDeleted(data);
            break;
        case "typing.start":
            onTypingStart(data);
            break;
        case "typing.stop":
            onTypingStop(data);
            break;
    }
}

function onFriendRequest(data) {
    // 更新好友请求徽标
    const badge = $("#requestBadge");
    const current = parseInt(badge.textContent) || 0;
    badge.textContent = current + 1;
    badge.style.display = "inline-flex";
    // 提示
    notifyMsg("好友请求", `${data.from_display_name} 申请添加你为好友`);
}

function onFriendAccepted(data) {
    // 对方接受了你的好友请求，刷新好友列表和会话列表
    notifyMsg("好友已添加", `${data.from_display_name} 已接受你的好友请求`);
    loadFriendList();
    loadConversations();
    // 更新好友 ID 集合
    friendIds.add(data.from_user_id);
}

function onFriendDeleted(data) {
    // 对方删除了好友关系，刷新列表
    notifyMsg("好友已删除", `${data.display_name} 已将你从好友列表中移除`);
    friendIds.delete(data.friend_id);
    loadFriendList();
    loadConversations();
}

// ─── Typing Indicators ───
let typingUsers = {};
let typingTimer = null;
function onTypingStart(data) {
    if (data.conversation_id !== currentConv) return;
    typingUsers[data.user_id] = { name: data.user_name, timer: Date.now() };
    updateTypingDisplay();
    // 3秒后自动清除
    clearTimeout(typingUsers[data.user_id]._t);
    typingUsers[data.user_id]._t = setTimeout(() => clearTyping(data.user_id), 3000);
}
function onTypingStop(data) { clearTyping(data.user_id); }
function clearTyping(userId) {
    delete typingUsers[userId];
    updateTypingDisplay();
}
function updateTypingDisplay() {
    const typingEl = document.getElementById("typingIndicator");
    if (!typingEl) return;
    const names = Object.values(typingUsers).map(u => u.name);
    if (names.length === 0) {
        typingEl.style.display = "none";
    } else if (names.length === 1) {
        typingEl.style.display = "block";
        typingEl.textContent = names[0] + " 正在输入...";
    } else {
        typingEl.style.display = "block";
        typingEl.textContent = names.join("、") + " 正在输入...";
    }
}
function sendTyping(state) {
    if (!currentConv || !ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ event: "typing." + state, conversation_id: currentConv }));
}

// ─── Reply State ───
let replyTarget = null; // {id, sender_name, preview}
function setReplyTarget(msgId, senderName, preview) {
    replyTarget = { id: msgId, sender_name: senderName, preview: preview };
    const bar = $("#replyBar");
    if (!bar) return;
    bar.style.display = "flex";
    bar.querySelector(".reply-preview-name").textContent = senderName;
    bar.querySelector(".reply-preview-text").textContent = preview;
    $("#msgInput").focus();
}
function cancelReply() {
    replyTarget = null;
    const bar = $("#replyBar");
    if (bar) bar.style.display = "none";
}

async function deleteFriend(friendId) {
    try {
        const resp = await fetch(`/api/friends/${encodeURIComponent(friendId)}/delete`, {
            method: "POST", headers: apiHeaders(),
        });
        const body = await resp.json();
        if (body.code === 0) {
            friendIds.delete(friendId);
            loadFriendList();
            loadConversations();
        } else {
            alert(body.message || "删除失败");
        }
    } catch (err) {
        console.error("删除好友失败", err);
    }
}

function onMessageRecalled(data) {
    delete msgCache[currentConv];
    const row = document.querySelector(`[data-msg-id="${data.message_id}"]`);
    if (row) {
        const body = row.querySelector(".msg-body");
        if (body) body.innerHTML = '<div class="msg-recall">[消息已撤回]</div>';
    }
}

// ─── API Calls ───
async function loadConversations() {
    try {
        const resp = await fetch("/api/conversations", { headers: apiHeaders() });
        const body = await resp.json();
        renderConvList(body.data || []);
    } catch (err) {
        console.error("加载会话失败", err);
    }
}

async function loadMessages(convId, appendMore = false) {
    lastMsgSender = null; lastMsgTime = null;

    const msgList = $("#messageList");

    // 首次加载用缓存
    if (msgCache[convId] && !appendMore) {
        msgList.querySelectorAll(".msg-row, .msg-system, .msg-date-sep").forEach(el => el.remove());
        const end = $("#msgEnd");
        end.insertAdjacentHTML("beforebegin", msgCache[convId]);
        msgList.scrollTo({top: msgList.scrollHeight, behavior: 'smooth'});
        // 从缓存 DOM 恢复 lastMsgDate，避免新消息重复日期线
        restoreLastDate();
        return;
    }

    // 上滑加载更多时，记录当前第一条日期线，避免交界处重复
    if (appendMore) {
        const firstSep = msgList.querySelector(".msg-date-sep");
        lastMsgDate = firstSep ? firstSep.textContent : null;
        // 还需获取当前第一条消息的时间，处理同天无 sep 的情况
        const firstRow = msgList.querySelector(".msg-row");
        if (!lastMsgDate && firstRow) {
            const timeEl = firstRow.querySelector(".msg-time");
            // 无法反推日期，只依赖 sep
        }
    } else {
        lastMsgDate = null;
        msgList.querySelectorAll(".msg-row, .msg-system, .msg-date-sep").forEach(el => el.remove());
    }

    const loader = document.getElementById("msgLoading");
    if (loader && !appendMore) loader.style.display = "block";

    try {
        let url = "/api/conversations/" + convId + "/messages?limit=30";
        if (appendMore && window._loadBefore) url += "&before=" + encodeURIComponent(window._loadBefore);
        const resp = await fetch(url, { headers: apiHeaders() });
        const body = await resp.json();
        if (loader) loader.style.display = "none";
        if (body.data) {
            const fragment = document.createDocumentFragment();
            body.data.messages.forEach(m => renderMessageDOM(fragment, m));
            if (appendMore) {
                const firstMsg = msgList.querySelector(".msg-row, .msg-system");
                const oldScroll = msgList.scrollHeight;
                if (firstMsg) firstMsg.parentNode.insertBefore(fragment, firstMsg);
                else msgList.insertBefore(fragment, $("#msgEnd"));
                // 去除交界处重复的日期分隔线
                removeDupDateSep();
                msgList.scrollTop = msgList.scrollHeight - oldScroll;
                delete msgCache[currentConv];
            } else {
                const end = $("#msgEnd");
                end.parentNode.insertBefore(fragment, end);
                msgCache[convId] = Array.from(msgList.querySelectorAll(".msg-row, .msg-system, .msg-date-sep"))
                    .map(el => el.outerHTML).join("");
                msgList.scrollTo({top: msgList.scrollHeight, behavior: 'smooth'});
            }
            window._loadBefore = body.data.next_cursor || null;
        }
    } catch (err) {
        if (loader) loader.style.display = "none";
    } finally {
        restoreLastDate();
    }
}

// DOM 版渲染（插入到 fragment）
function renderMessageDOM(parent, m) {
    insertDateSep(parent, m.created_at);
    const isMine = m.sender_id === user.id;
    const row = document.createElement("div");
    row.className = "msg-row" + (isMine ? " mine" : "");
    if (m.mention_all) row.classList.add("mention-all");
    row.dataset.msgId = m.id;
    row.dataset.senderId = m.sender_id;
    row.id = "msg-" + m.id;

    // 消息合并：同一人2分钟内不重复显示头像和名字
    const merge = shouldMerge(m.sender_id, m.created_at);
    if (merge) row.classList.add("msg-merged");
    if (!merge) { lastMsgSender = m.sender_id; lastMsgTime = m.created_at; }

    // 引用消息预览
    let replyHtml = "";
    if (m.reply_to) {
        const r = typeof m.reply_to === "string" ? JSON.parse(m.reply_to) : m.reply_to;
        if (r && r.id) {
            replyHtml = `<div class="msg-reply-quote" onclick="document.getElementById('msg-${r.id}')?.scrollIntoView({behavior:'smooth',block:'center'});document.getElementById('msg-${r.id}')?.classList.add('msg-highlight');setTimeout(()=>document.getElementById('msg-${r.id}')?.classList.remove('msg-highlight'),2000)"><div class="quote-name">${escapeHtml(r.sender_name)}</div><div class="quote-text">${escapeHtml(r.preview || '')}</div></div>`;
        }
    }

    let contentHtml;
    if (m.message_type === "recalled") {
        contentHtml = `<div class="msg-recall">${escapeHtml(m.content)}</div>`;
    } else if (m.message_type === "image") {
        contentHtml = `<img class="msg-image" src="${escapeHtml(m.content)}" alt="图片" loading="lazy" onclick="viewImage(this.src)" oncontextmenu="showImageCtxMenu(event,'${m.id}','${escapeHtml(m.content)}')">`;
    } else if (m.message_type === "sticker") {
        contentHtml = `<img class="msg-sticker" src="${escapeHtml(m.content)}" alt="表情包" loading="lazy" onclick="viewImage(this.src)" oncontextmenu="showImageCtxMenu(event,'${m.id}','${escapeHtml(m.content)}')">`;
    } else if (m.message_type === "file") {
        const fd = parseFileContent(m.content);
        contentHtml = `<div class="msg-file" onclick="window.open('${escapeHtml(fd.url)}')"><div class="msg-file-icon">📄</div><div class="msg-file-info"><div class="msg-file-name">${escapeHtml(fd.name || '文件')}</div><div class="msg-file-size">${fd.size || ''}</div></div></div>`;
    } else {
        contentHtml = `<div class="msg-bubble">${renderMarkdown(m.content)}</div>`;
    }
    const role = memberRoles[m.sender_id];
    const roleClass = role === "owner" ? " avatar-owner" : role === "admin" ? " avatar-admin" : "";
    const avatarHtml = `<div class="msg-avatar${roleClass}">${avatarImg(m.sender_avatar, m.sender_name[0], 36, 36, '8px', m.sender_id)}</div>`;
    const senderHtml = (!isMine && !merge) ? `<div class="msg-sender">${escapeHtml(m.sender_name)}${role === "owner" ? ' <span style="color:#ffd700;font-size:11px;">👑群主</span>' : role === "admin" ? ' <span style="color:#5b9bd5;font-size:11px;">⭐管理</span>' : ''}</div>` : "";
    const moreBtn = (m.message_type === "text" && m.content) ? `<span class="msg-more-btn" data-msg-id="${m.id}" data-msg-content="${escapeHtml(m.content).replace(/"/g, '&quot;')}" data-msg-sender="${escapeHtml(m.sender_name || '')}" data-msg-mine="${isMine ? '1' : '0'}">⋯</span>` : "";
    row.innerHTML = `
        ${avatarHtml}
        <div class="msg-body">
            ${senderHtml}
            <div style="position:relative">${replyHtml}${contentHtml}${moreBtn}</div>
            ${merge ? "" : `<div class="msg-time">${timeFmt(m.created_at)}</div>`}
        </div>`;
    parent.appendChild(row);
}

// 新消息到来时失效缓存
function onNewMessage(data) {
    if (!data.id && data.message_id) data.id = data.message_id;
    // 直接更新对应会话列表项
    const preview = data.message_type === "image" ? "[图片]" : data.message_type === "sticker" ? "[表情包]" : (data.content || "").substring(0, 50);
    document.querySelectorAll(".conv-item").forEach(el => {
        if (el.dataset.convId === data.conversation_id) {
            const lastEl = el.querySelector(".conv-info-last");
            if (lastEl) lastEl.textContent = preview;
            const timeEl = el.querySelector(".conv-info-time");
            if (timeEl) timeEl.textContent = "刚刚";
            // 移到顶部
            el.parentNode.insertBefore(el, el.parentNode.firstChild);
        }
    });
    loadConversations();
    if (currentConv !== data.conversation_id) {
        notifyMsg(data.sender_name || "新消息", data.message_type === "image" ? "[图片]" : data.message_type === "sticker" ? "[表情包]" : (data.content || "").substring(0, 50));
        playSound();
        return;
    }
    if (data.sender_id === user.id) {
        removeSendingPlaceholder();
        // 删除所有临时消息（id 以 msg-c 开头）
        document.querySelectorAll('[id^="msg-c"]').forEach(el => el.remove());
        document.querySelectorAll(".msg-status.sending").forEach(el => el.remove());
        delete msgCache[currentConv];
        renderMessage(data);
        return;
    } else {
        ws?.send(JSON.stringify({ event: "message.ack", message_id: data.message_id }));
    }
    delete msgCache[currentConv];
    renderMessage(data);
}

let myStatus = "online"; // online / busy / away
function setMyStatus(s) {
    myStatus = s;
    localStorage.setItem("myStatus", s);
    const dot = document.getElementById("myOnlineDot");
    if (dot) { dot.className = "online-dot " + s; dot.title = s === "online" ? "在线" : s === "busy" ? "忙碌" : "离线"; }
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ event: "status.change", status: s }));
}

let isRoomOwner = false;
let myRoomRole = "member";
const memberRoles = {}; // {user_id: "owner" | "admin" | "member"} — for avatar decorations

// 预加载成员角色，仅填充 memberRoles 映射（供消息渲染时头像挂饰使用）
async function preloadMemberRoles(convId) {
    try {
        const resp = await fetch("/api/conversations/" + convId + "/members", { headers: apiHeaders() });
        const body = await resp.json();
        const members = body.data || [];
        for (const key in memberRoles) delete memberRoles[key];
        members.forEach(m => { memberRoles[m.user_id] = m.role; });
    } catch (err) {
        // 静默失败，不影响消息加载
    }
}

async function loadMembers(convId, convData) {
    try {
        let cData = convData;
        if (!cData) {
            const cr = await fetch("/api/conversations/" + convId, { headers: apiHeaders() });
            const cb = await cr.json();
            cData = cb.data || {};
        }
        const resp = await fetch("/api/conversations/" + convId + "/members", { headers: apiHeaders() });
        const body = await resp.json();
        const members = body.data || [];
        // 清空并重建角色映射
        for (const key in memberRoles) delete memberRoles[key];
        members.forEach(m => { memberRoles[m.user_id] = m.role; });
        const me = members.find(m => m.user_id === user.id);
        myRoomRole = me ? me.role : "member";
        isRoomOwner = cData.is_owner || false;
        renderMembers(members, isRoomOwner, myRoomRole);
    } catch (err) {
        console.error("加载成员失败", err);
    }
}

async function createRoom() {
    const name = $("#roomName").value.trim();
    const joinMode = $("#joinMode").value;
    const maxMembers = parseInt($("#maxMembers").value) || 100;
    const errEl = $("#createRoomError");
    const resultEl = $("#createRoomResult");

    errEl.style.display = "none";
    resultEl.style.display = "none";

    try {
        const resp = await fetch("/api/conversations/room", {
            method: "POST", headers: apiHeaders(),
            body: JSON.stringify({ room_name: name, join_mode: joinMode, max_members: maxMembers }),
        });
        const body = await resp.json();
        if (body.code !== 0) {
            errEl.textContent = body.message; errEl.style.display = "block"; return;
        }
        $("#createdRoomCode").textContent = body.data.room_code;
        resultEl.style.display = "block";
        // 刷新列表
        setTimeout(() => {
            closeModal("createRoomModal");
            loadConversations();
        }, 1500);
    } catch (err) {
        errEl.textContent = "创建失败"; errEl.style.display = "block";
    }
}

async function joinRoom() {
    const code = $("#roomCodeInput").value.trim().toUpperCase();
    const errEl = $("#joinRoomError");
    errEl.style.display = "none";

    try {
        const resp = await fetch("/api/conversations/join", {
            method: "POST", headers: apiHeaders(),
            body: JSON.stringify({ room_code: code }),
        });
        const body = await resp.json();
        if (body.code !== 0) {
            errEl.textContent = body.message; errEl.style.display = "block"; return;
        }
        closeModal("joinRoomModal");
        loadConversations();
        // 如果已经在房间，直接打开
        if (body.data.room_id) {
            openConversation(body.data.room_id, body.data.room_name);
        }
    } catch (err) {
        errEl.textContent = "加入失败"; errEl.style.display = "block";
    }
}

// ─── Render ───
function renderConvList(convs) {
    const container = $("#convList");
    if (!convs.length) {
        container.innerHTML = '<div class="empty-state">暂无会话，创建或加入一个房间吧</div>';
        return;
    }
    container.innerHTML = convs.map(c => `
        <div class="conv-item${currentConv === c.id ? " active" : ""}${c.pinned ? " pinned" : ""}" data-conv-id="${c.id}" data-conv-name="${escapeHtml(c.name)}">
            ${c.pinned ? '<span class="pin-badge" title="已置顶">📌</span>' : ""}
            <button class="btn-pin-toggle" title="${c.pinned ? '取消置顶' : '置顶'}">${c.pinned ? '📌' : '📍'}</button>
            <div class="conv-avatar-sm">${avatarImg(c.avatar_url, c.name[0]||"?", 42, 42, '10px', c.id)}</div>
            <div class="conv-info">
                <div class="conv-info-top">
                    <span class="conv-info-name">${escapeHtml(c.name)}</span>
                    <span class="conv-info-time">${timeFmt(c.last_time)}</span>
                </div>
                <div class="conv-info-last">${escapeHtml(c.last_message || "暂无消息")}</div>
            </div>
            ${c.unread > 0 ? `<span class="unread-badge">${c.unread >= 99 ? "99+" : c.unread}</span>` : ""}
        </div>
    `).join("");

    // 绑定置顶按钮
    container.querySelectorAll(".btn-pin-toggle").forEach(btn => {
        btn.addEventListener("click", (e) => {
            e.stopPropagation();
            const item = btn.closest(".conv-item");
            togglePin(item.dataset.convId, item.classList.contains("pinned"));
        });
    });
}

async function togglePin(convId, isPinned) {
    const action = isPinned ? "unpin" : "pin";
    try {
        const resp = await fetch(`/api/conversations/${convId}/${action}`, {
            method: "POST",
            headers: apiHeaders(),
        });
        const body = await resp.json();
        if (body.code === 0) {
            loadConversations();
        }
    } catch (err) {
        console.error("置顶操作失败", err);
    }
}

function renderMessage(m, status) {
    const container = $("#messageList");
    insertDateSep(container, m.created_at);
    const isMine = m.sender_id === user.id;
    const row = document.createElement("div");
    row.className = "msg-row" + (isMine ? " mine" : "");
    if (m.mention_all) row.classList.add("mention-all");
    row.dataset.msgId = m.id;
    row.dataset.senderId = m.sender_id;
    row.id = "msg-" + m.id;
    const merge = shouldMerge(m.sender_id, m.created_at);
    if (merge) row.classList.add("msg-merged");
    if (!merge) { lastMsgSender = m.sender_id; lastMsgTime = m.created_at; }

    let replyHtml = "";
    if (m.reply_to) {
        const r = typeof m.reply_to === "string" ? JSON.parse(m.reply_to) : m.reply_to;
        if (r && r.id) {
            replyHtml = `<div class="msg-reply-quote" onclick="document.getElementById('msg-${r.id}')?.scrollIntoView({behavior:'smooth',block:'center'});document.getElementById('msg-${r.id}')?.classList.add('msg-highlight');setTimeout(()=>document.getElementById('msg-${r.id}')?.classList.remove('msg-highlight'),2000)"><div class="quote-name">${escapeHtml(r.sender_name)}</div><div class="quote-text">${escapeHtml(r.preview || '')}</div></div>`;
        }
    }

    let contentHtml;
    if (m.message_type === "recalled") {
        contentHtml = `<div class="msg-recall">${escapeHtml(m.content)}</div>`;
    } else if (m.message_type === "image") {
        contentHtml = `<img class="msg-image" src="${escapeHtml(m.content)}" alt="图片" loading="lazy" onclick="viewImage(this.src)" oncontextmenu="showImageCtxMenu(event,'${m.id}','${escapeHtml(m.content)}')">`;
    } else if (m.message_type === "sticker") {
        contentHtml = `<img class="msg-sticker" src="${escapeHtml(m.content)}" alt="表情包" loading="lazy" onclick="viewImage(this.src)" oncontextmenu="showImageCtxMenu(event,'${m.id}','${escapeHtml(m.content)}')">`;
    } else if (m.message_type === "file") {
        const fileData = parseFileContent(m.content);
        contentHtml = `
            <div class="msg-file" onclick="window.open('${escapeHtml(fileData.url)}')">
                <div class="msg-file-icon">📄</div>
                <div class="msg-file-info">
                    <div class="msg-file-name">${escapeHtml(fileData.name || "文件")}</div>
                    <div class="msg-file-size">${fileData.size || ""}</div>
                </div>
            </div>`;
    } else {
        contentHtml = `<div class="msg-bubble">${renderMarkdown(m.content)}</div>`;
    }

    let statusHtml = "";
    if (isMine && status) {
        statusHtml = `<div class="msg-status ${status}">${status === "sending" ? "发送中..." : status === "sent" ? "已发送" : "发送失败(点击重试)"}</div>`;
    }

    const role2 = memberRoles[m.sender_id];
    const roleClass2 = role2 === "owner" ? " avatar-owner" : role2 === "admin" ? " avatar-admin" : "";
    const moreBtn2 = (m.message_type === "text" && m.content) ? `<span class="msg-more-btn" data-msg-id="${m.id}" data-msg-content="${escapeHtml(m.content).replace(/"/g, '&quot;')}" data-msg-sender="${escapeHtml(m.sender_name || '')}" data-msg-mine="${isMine ? '1' : '0'}">⋯</span>` : "";
    row.innerHTML = `
        <div class="msg-avatar${roleClass2}">${avatarImg(m.sender_avatar, m.sender_name[0], 36, 36, '8px', m.sender_id)}</div>
        <div class="msg-body">
            ${!isMine ? `<div class="msg-sender">${escapeHtml(m.sender_name)}${role2 === "owner" ? ' <span style="color:#ffd700;font-size:11px;">👑群主</span>' : role2 === "admin" ? ' <span style="color:#5b9bd5;font-size:11px;">⭐管理</span>' : ''}</div>` : ""}
            <div style="position:relative">${replyHtml}${contentHtml}${moreBtn2}</div>
            <div class="msg-time">${timeFmt(m.created_at)}</div>
            ${statusHtml}
        </div>
    `;

    const end = $("#msgEnd");
    end.parentNode.insertBefore(row, end);
    const nearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 200;
    if (nearBottom) {
        container.scrollTo({top: container.scrollHeight, behavior: 'smooth'});
    } else {
        unreadJumpCount++;
        updateJumpBadge();
    }
}

function parseFileContent(content) {
    try { return JSON.parse(content); } catch { return { url: content, name: "文件", size: "" }; }
}

// ─── Message Recall ───
async function recallMessage(msgId) {
    if (!confirm("确定撤回这条消息吗？")) return;
    try {
        const resp = await fetch(`/api/messages/${msgId}/recall`, { method: "POST", headers: apiHeaders() });
        const body = await resp.json();
        if (body.code === 0) {
            delete msgCache[currentConv];
            // 直接更新 DOM，秒撤回
            const row = document.querySelector(`[data-msg-id="${msgId}"]`);
            if (row) {
                const bodyEl = row.querySelector(".msg-body");
                if (bodyEl) bodyEl.innerHTML = '<div class="msg-recall">[消息已撤回]</div>';
            }
        } else {
            alert(body.message);
        }
    } catch (err) { alert("撤回失败"); }
}

// ─── File Upload ───
async function uploadAndSendFile(file) {
    if (!currentConv) return;
    if (file.size > 50 * 1024 * 1024) { alert("文件大小不能超过 50MB"); return; }
    showSendingPlaceholder("文件上传中...");
    // 先试 HTTP（快），失败走 WebSocket
    const form = new FormData(); form.append("file", file);
    try {
        const resp = await fetch("/api/upload/file", { method: "POST", headers: { "Authorization": "Bearer " + token }, body: form });
        if (resp.ok) {
            const body = await resp.json();
            removeSendingPlaceholder();
            if (body.code === 0) {
                sendRawMessage(JSON.stringify({ name: file.name, url: body.data.url, size: formatSize(body.data.size) }), body.data.file_type);
            } else { alert(body.message); }
            return;
        }
    } catch(e) {}
    // WebSocket fallback
    const reader = new FileReader();
    reader.onload = () => {
        removeSendingPlaceholder();
        const b64 = reader.result.split(",")[1];
        if (ws?.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ event: "file.upload", conversation_id: currentConv, filename: file.name, data: b64, message_type: "file" }));
        } else { alert("连接断开，请重试"); }
    };
    reader.onerror = () => { removeSendingPlaceholder(); alert("读取失败"); };
    reader.readAsDataURL(file);
}

function formatSize(bytes) {
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1048576) return (bytes / 1024).toFixed(1) + " KB";
    return (bytes / 1048576).toFixed(1) + " MB";
}

let sendingEl = null;
function showSendingPlaceholder(text) {
    removeSendingPlaceholder();
    const end = document.getElementById("msgEnd");
    if (!end) return;
    sendingEl = document.createElement("div");
    sendingEl.className = "msg-row mine";
    sendingEl.innerHTML = `<div class="msg-avatar">${avatarImg(user.avatar_url, user.display_name[0], 36, 36, '8px')}</div><div class="msg-body"><div class="msg-image-loading">${text}</div></div>`;
    end.parentNode.insertBefore(sendingEl, end);
    $("#messageList").scrollTo({top: $("#messageList")[0].scrollHeight, behavior: 'smooth'});
}
function removeSendingPlaceholder() {
    if (sendingEl) { sendingEl.remove(); sendingEl = null; }
}

function sendRawMessage(content, msgType) {
    try { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ event: "message.send", conversation_id: currentConv, content, message_type: msgType, client_send_time: Date.now() })); else fallbackRest(content, msgType); } catch { fallbackRest(content, msgType); }
}
function fallbackRest(content, msgType, clientId) {
    fetch("/api/messages", { method: "POST", headers: apiHeaders(),
        body: JSON.stringify({ conversation_id: currentConv, content, message_type: msgType, client_send_time: Date.now() })
    }).then(r => r.json()).then(b => {
        if (b.code === 0) { delete msgCache[currentConv]; loadMessages(currentConv); }
        else { if (clientId) markFailed(clientId); }
    }).catch(() => { if (clientId) markFailed(clientId); });
}

// 图片预览
function viewImage(src) {
    const overlay = document.createElement("div");
    overlay.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,0);display:flex;align-items:center;justify-content:center;z-index:2000;cursor:pointer;transition:background .3s ease;";
    overlay.innerHTML = `<img src="${src}" style="max-width:90vw;max-height:90vh;border-radius:10px;opacity:0;transform:scale(.92);transition:all .3s cubic-bezier(.22,.61,.36,1);">`;
    overlay.addEventListener("click", () => {
        overlay.style.background = "rgba(0,0,0,0)";
        overlay.firstChild.style.opacity = "0";
        overlay.firstChild.style.transform = "scale(.92)";
        setTimeout(() => overlay.remove(), 300);
    });
    document.body.appendChild(overlay);
    // 触发入场动画
    requestAnimationFrame(() => {
        overlay.style.background = "rgba(0,0,0,.85)";
        overlay.firstChild.style.opacity = "1";
        overlay.firstChild.style.transform = "scale(1)";
    });
}

function renderMembers(members, isOwner, myRole) {
    const container = $("#memberList");
    container.innerHTML = members.map(m => {
        let actions = "";
        const roleLabel = m.role === "owner" ? "群主" : m.role === "admin" ? "管理员" : "成员";
        // 群主可以对非群主成员操作
        if (isOwner && m.role !== "owner") {
            actions += `<button class="btn-set-admin" data-user-id="${m.user_id}" data-role="${m.role}">${m.role === "admin" ? "取消管理员" : "设为管理员"}</button>`;
            actions += `<button class="btn-remove-member" data-user-id="${m.user_id}" title="移除">✕</button>`;
        }
        // 管理员可以移除普通成员
        if (myRole === "admin" && m.role === "member") {
            actions += `<button class="btn-remove-member" data-user-id="${m.user_id}" title="移除">✕</button>`;
        }
        const roleClass3 = m.role === "owner" ? " avatar-owner" : m.role === "admin" ? " avatar-admin" : "";
        return `
        <div class="member-item" data-member-id="${m.user_id}">
            <div class="member-avatar${roleClass3}">${avatarImg(m.avatar_url, m.display_name[0], 32, 32, '50%', m.user_id)}</div>
            <span class="member-name">${escapeHtml(m.display_name)}</span>
            <span class="member-role">${roleLabel}</span>
            <span class="online-dot${m.online ? " online" : " offline"}"></span>
            ${actions}
        </div>`;
    }).join("");
    // 显示添加区域
    if (isOwner) {
        $("#memberAddArea").style.display = "flex";
    } else {
        $("#memberAddArea").style.display = "none";
    }
}

async function addMemberByUsername() {
    const input = $("#addMemberInput");
    const username = input.value.trim();
    if (!username || !currentConv) return;
    try {
        const resp = await fetch(`/api/conversations/${currentConv}/members/add`, {
            method: "POST", headers: apiHeaders(),
            body: JSON.stringify({ username }),
        });
        const body = await resp.json();
        if (body.code === 0) { input.value = ""; loadMembers(currentConv); }
        else alert(body.message);
    } catch (err) { alert("添加失败"); }
}

async function removeMember(userId) {
    if (!confirm("确定移除此成员吗？")) return;
    try {
        const resp = await fetch(`/api/conversations/${currentConv}/members/remove`, {
            method: "POST", headers: apiHeaders(),
            body: JSON.stringify({ user_id: userId }),
        });
        const body = await resp.json();
        if (body.code === 0) loadMembers(currentConv);
        else alert(body.message);
    } catch (err) { alert("移除失败"); }
}

function onMoodChange(data) {
    // 只更新当前私聊对象的心情
    if (currentConv) {
        fetch(`/api/conversations/${currentConv}`, { headers: apiHeaders() }).then(r => r.json()).then(b => {
            if (b.data && b.data.mood) {
                const me = document.getElementById("convMood");
                if (me) me.textContent = b.data.mood;
            }
        });
    }
}

function onStatusChange(data) {
    document.querySelectorAll("[data-member-id]").forEach(item => {
        if (item.dataset.memberId === data.user_id) {
            const dot = item.querySelector(".online-dot, .friend-item-online");
            if (dot) {
                const base = dot.className.split(" ")[0];
                dot.className = base + " " + data.status;
            }
        }
    });
}

function onUserStatus(data) {
    document.querySelectorAll("[data-member-id]").forEach(item => {
        if (item.dataset.memberId === data.user_id) {
            const dot = item.querySelector(".online-dot, .friend-item-online");
            if (dot) {
                const base = dot.className.split(" ")[0];
                dot.className = base + " " + (data.status === "online" ? "online" : "off");
            }
        }
    });
}

// ─── Chat Navigation ───
function openConversation(convId, convName) {
    currentConv = convId;
    // 批量 DOM 更新，减少重排
    requestAnimationFrame(() => {
        $("#chatPlaceholder").style.display = "none";
        const win = $("#chatWindow");
        win.style.display = "flex";
        $("#convName").textContent = convName;
        $("#convAvatar").textContent = convName[0] || "?";
        const me = document.getElementById("convMood");
        if (me) me.textContent = "";
        $("#convAvatar").style.backgroundImage = "";
        $("#leaveBtn").style.display = "none";
        $("#dissolveBtn").style.display = "none";
        $("#deleteChatBtn").style.display = "none";
        $("#chatActions").style.display = "none";
        $("#convMeta").textContent = "";
        $("#msgInput").focus();
    });

    // 先加载成员角色（头像挂饰需要），再加载消息
    preloadMemberRoles(convId).then(() => loadMessages(convId));
    loadConvInfo(convId);
    // 立即清除红点
    $$(".conv-item").forEach(el => {
        if (el.dataset.convId === convId) {
            const b = el.querySelector(".unread-badge");
            if (b) b.remove();
        }
    });
    fetch(`/api/conversations/${convId}/read`, { method: "POST", headers: apiHeaders() });

    // 更新侧边栏 active 状态
    $$(".conv-item").forEach(el => {
        el.classList.toggle("active", el.dataset.convId === convId);
    });
}

async function loadConvInfo(convId) {
    try {
        const resp = await fetch("/api/conversations/" + convId, { headers: apiHeaders() });
        const body = await resp.json();
        if (body.data) {
            const d = body.data;
            // 批量 DOM 更新，一帧内完成
            requestAnimationFrame(() => {
                setConvAvatar(d.avatar_url, d.name ? d.name[0] : "?");
                const me = document.getElementById("convMood");
                if (me) me.textContent = d.mood || "";
                if (d.room_code) {
                    $("#convMeta").innerHTML = '加入码：<strong id="convRoomCode">' + escapeHtml(d.room_code) + '</strong> <button class="btn-copy" id="copyRoomCode" title="复制加入码">复制</button>';
                } else {
                    $("#convMeta").textContent = d.type === "single" ? "私聊" : "";
                }
                $("#chatActions").style.display = "flex";
                if (d.type === "single") {
                    $("#leaveBtn").style.display = "none";
                    $("#dissolveBtn").style.display = "none";
                    $("#deleteChatBtn").style.display = "inline-block";
                } else if (d.type === "room") {
                    $("#deleteChatBtn").style.display = "none";
                    if (d.is_owner) {
                        $("#leaveBtn").style.display = "none";
                        $("#dissolveBtn").style.display = "inline-block";
                    } else {
                        $("#leaveBtn").style.display = "inline-block";
                        $("#dissolveBtn").style.display = "none";
                    }
                }
            });
            loadMembers(convId, d);
            loadAtMembers();
            loadAnnouncement(convId);
        }
    } catch (err) {
        console.error("加载房间信息失败", err);
    }
}

// ─── Send Message ───
function sendMessage() {
    if (!currentConv) return;
    const input = $("#msgInput");
    const content = input.value.trim();
    if (!content) return;

    const clientId = "c" + Date.now() + Math.random().toString(36).slice(2,6);
    const msgObj = { id: clientId, conversation_id: currentConv, sender_id: user.id,
        sender_name: user.display_name, sender_avatar: user.avatar_url,
        content: content, message_type: "text", created_at: new Date().toISOString() + "Z",
        reply_to: replyTarget };

    // 先渲染 "发送中"
    renderMessage(msgObj, "sending");
    input.value = "";
    input.style.height = "auto";

    // 发送
    const payload = { event: "message.send", conversation_id: currentConv, content, message_type: "text", client_send_time: Date.now() };
    if (replyTarget) {
        payload.reply_to = replyTarget;
        cancelReply();
    }
    const doSend = () => {
        try {
            if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
            else fallbackRest(content, "text", clientId);
        } catch(e) { markFailed(clientId); }
    };
    pendingMsgs[clientId] = { content, convId: currentConv, retries: 0, doSend };
    doSend();
}

function markFailed(clientId) {
    const row = document.getElementById("msg-" + clientId);
    if (row) {
        const statusEl = row.querySelector(".msg-status");
        if (statusEl) { statusEl.className = "msg-status failed"; statusEl.textContent = "发送失败(点击重试)"; }
    }
    pendingMsgs[clientId] = null;
}

function retryMessage(clientId) {
    const p = pendingMsgs[clientId];
    if (!p) return;
    const row = document.getElementById("msg-" + clientId);
    if (row) {
        const statusEl = row.querySelector(".msg-status");
        if (statusEl) { statusEl.className = "msg-status sending"; statusEl.textContent = "发送中..."; }
    }
    p.doSend();
}

// ─── Event Bindings ───
function bindEvents() {
    // 发送按钮
    $("#sendBtn").addEventListener("click", sendMessage);

    // @ 成员列表
    let atPickerVisible = false, atStartPos = 0;
    $("#msgInput").addEventListener("input", (e) => {
        const val = e.target.value;
        const pos = e.target.selectionStart;
        // 找最近的 @
        const lastAt = val.lastIndexOf("@", pos - 1);
        if (lastAt >= 0 && (lastAt === 0 || val[lastAt - 1] === " " || val[lastAt - 1] === "\n")) {
            const query = val.substring(lastAt + 1, pos).toLowerCase();
            if (query.length <= 20 && !atPickerVisible) {
                showAtPicker(query);
                atStartPos = lastAt;
                atPickerVisible = true;
            } else if (atPickerVisible) {
                updateAtPicker(query);
            }
        } else if (atPickerVisible) {
            hideAtPicker();
        }
    });
    function showAtPicker(query) {
        const picker = document.getElementById("atPicker");
        if (!picker) return;
        picker.style.display = "block";
        updateAtPicker(query);
    }
    function updateAtPicker(query) {
        const picker = document.getElementById("atPicker");
        if (!picker) return;
        const items = document.querySelectorAll(".at-member");
        let visible = false;
        items.forEach(el => {
            const name = el.textContent.toLowerCase();
            el.style.display = !query || name.includes(query) ? "flex" : "none";
            if (el.style.display !== "none") visible = true;
        });
        picker.style.display = visible ? "block" : "none";
    }
    function hideAtPicker() {
        const p = document.getElementById("atPicker");
        if (p) p.style.display = "none";
        atPickerVisible = false;
    }
    document.addEventListener("click", (e) => {
        if (!e.target.closest("#atPicker") && !e.target.closest("#msgInput")) hideAtPicker();
    });
    document.getElementById("atPicker")?.addEventListener("click", (e) => {
        const item = e.target.closest(".at-member");
        if (!item) return;
        const input = $("#msgInput");
        const name = item.textContent;
        input.value = input.value.substring(0, atStartPos) + "@" + name + " " + input.value.substring(input.selectionStart);
        hideAtPicker();
        input.focus();
    });
    // 加载@列表
    function loadAtMembers() {
        const picker = document.getElementById("atPicker");
        if (!picker || !currentConv) return;
        fetch("/api/conversations/" + currentConv + "/members", { headers: apiHeaders() })
            .then(r => r.json()).then(b => {
                if (b.data) picker.innerHTML = b.data.map(m => `<div class="at-member">${escapeHtml(m.display_name)}</div>`).join("");
            });
    }

    // QQ-like: Enter 发送，Ctrl/Shift/Meta+Enter 换行
    $("#msgInput").addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
            e.preventDefault();
            sendMessage();
        }
    });
    $("#msgInput").addEventListener("input", () => {
        const ta = $("#msgInput");
        ta.style.height = "auto";
        ta.style.height = Math.min(ta.scrollHeight, 120) + "px";
    });

    // 用户头像上传
    $("#myAvatar").addEventListener("click", () => $("#avatarInput").click());
    $("#avatarInput").addEventListener("change", async () => {
        const file = $("#avatarInput").files[0];
        if (!file) return;
        if (!confirm("是否更换个人头像？")) { $("#avatarInput").value = ""; return; }
        if (file.size > 5 * 1024 * 1024) { alert("头像不能超过 5MB"); $("#avatarInput").value = ""; return; }
        const form = new FormData(); form.append("file", file);
        try {
            const resp = await fetch("/api/users/me/avatar", { method: "POST", headers: { "Authorization": "Bearer " + token }, body: form });
            const body = await resp.json();
            if (body.code === 0) {
                setUserAvatar(body.data.avatar_url + "?t=" + Date.now(), "");
                user.avatar_url = body.data.avatar_url;
                sessionStorage.setItem("user", JSON.stringify(user));
                loadFriendList();
            } else { alert(body.message); }
        } catch (err) { alert("上传失败"); }
        $("#avatarInput").value = "";
    });

    // 群头像上传（仅群主可用）
    $("#convAvatar").addEventListener("click", () => {
        if (isRoomOwner) $("#roomAvatarInput").click();
    });
    $("#roomAvatarInput").addEventListener("change", async () => {
        if (!isRoomOwner) { $("#roomAvatarInput").value = ""; return; }
        const file = $("#roomAvatarInput").files[0];
        if (!file || !currentConv) return;
        if (!confirm("是否更换群聊头像？")) { $("#roomAvatarInput").value = ""; return; }
        if (file.size > 5 * 1024 * 1024) { alert("头像不能超过 5MB"); $("#roomAvatarInput").value = ""; return; }
        const form = new FormData(); form.append("file", file);
        try {
            const resp = await fetch(`/api/conversations/${currentConv}/avatar`, { method: "POST", headers: { "Authorization": "Bearer " + token }, body: form });
            const body = await resp.json();
            if (body.code === 0) {
                const avatarUrl = body.data.avatar_url + "?t=" + Date.now();
                setConvAvatar(avatarUrl, "");
                loadConversations();
            } else { alert(body.message); }
        } catch (err) { alert("上传失败"); }
        $("#roomAvatarInput").value = "";
    });

    // 暗色模式 Ctrl+D
    if (localStorage.getItem("darkMode") === "1") document.body.classList.add("dark");
    // 搜索 Ctrl+F
    document.addEventListener("keydown", (e) => {
        if (e.ctrlKey && e.key === "d") { e.preventDefault();
            document.body.classList.toggle("dark");
            localStorage.setItem("darkMode", document.body.classList.contains("dark") ? "1" : "0");
        }
        if (e.ctrlKey && e.key === "f" && currentConv) { e.preventDefault(); openSearchBar(); }
    });

    // 暗色模式切换
    if (localStorage.getItem("chatDark") === "1") document.body.classList.add("dark-chat");
    $("#darkToggle").addEventListener("click", () => {
        document.body.classList.toggle("dark-chat");
        localStorage.setItem("chatDark", document.body.classList.contains("dark-chat") ? "1" : "0");
    });

    // 退出登录
    $("#logoutBtn").addEventListener("click", () => {
        sessionStorage.clear();
        ws?.close();
        window.location.href = "/login";
    });

    // 会话列表点击
    $("#convList").addEventListener("click", (e) => {
        const item = e.target.closest(".conv-item");
        if (!item) return;
        openConversation(item.dataset.convId, item.dataset.convName);
    });

    // 创建房间弹窗
    $("#createRoomBtn").addEventListener("click", () => openModal("createRoomModal"));
    $("#joinRoomBtn").addEventListener("click", () => openModal("joinRoomModal"));
    $("#confirmCreateRoom").addEventListener("click", createRoom);
    $("#confirmJoinRoom").addEventListener("click", joinRoom);

    // 关闭弹窗
    $$("[data-close]").forEach(btn => {
        btn.addEventListener("click", () => closeModal(btn.dataset.close));
    });
    // 点击遮罩关闭
    $$(".modal-overlay").forEach(overlay => {
        overlay.addEventListener("click", (e) => {
            if (e.target === overlay) closeModal(overlay.id);
        });
    });

    // 成员面板（CSS过渡动画）
    $("#showMembersBtn").addEventListener("click", () => {
        $("#memberPanel").classList.remove("hidden");
    });
    $("#closeMemberPanel").addEventListener("click", () => {
        $("#memberPanel").classList.add("hidden");
    });

    // 复制房间码（事件委托）
    document.addEventListener("click", (e) => {
        if (e.target.id === "copyRoomCode" || e.target.closest("#copyRoomCode")) {
            const code = $("#convRoomCode").textContent;
            if (code && code !== "-") {
                navigator.clipboard.writeText(code).then(() => {
                    const btn = $("#copyRoomCode");
                    btn.textContent = "已复制!";
                    setTimeout(() => { btn.textContent = "复制"; }, 1500);
                });
            }
        }
    });

    // 表情按钮 — 打开合并面板（表情 + 表情包）
    $("#emojiBtn").addEventListener("click", () => {
        const picker = $("#emojiPicker");
        if (picker.style.display === "none") {
            // 初始化 emoji 网格
            const emojiContent = document.getElementById("emojiTabContent");
            if (emojiContent && !emojiContent.children.length) {
                emojiContent.innerHTML = EMOJIS.map(e => `<span>${e}</span>`).join("");
            }
            picker.style.display = "flex";
        } else {
            picker.style.display = "none";
        }
    });

    // 表情面板 tab 切换
    document.getElementById("emojiPicker")?.addEventListener("click", (e) => {
        const tab = e.target.closest(".emoji-tab");
        if (tab) {
            document.querySelectorAll(".emoji-tab").forEach(t => t.classList.remove("active"));
            tab.classList.add("active");
            const tabName = tab.dataset.tab;
            document.getElementById("emojiTabContent").style.display = tabName === "emoji" ? "grid" : "none";
            document.getElementById("stickerTabContent").style.display = tabName === "sticker" ? "flex" : "none";
            if (tabName === "sticker") loadStickers();
        }
    });

    // 点击 emoji 表情插入
    document.getElementById("emojiTabContent")?.addEventListener("click", (e) => {
        if (e.target.tagName === "SPAN") {
            const input = $("#msgInput");
            input.value += e.target.textContent;
            input.focus();
            $("#emojiPicker").style.display = "none";
        }
    });

    // 点击其他地方关闭表情面板
    document.addEventListener("click", (e) => {
        if (!e.target.closest("#emojiBtn") && !e.target.closest("#emojiPicker")) {
            const picker = $("#emojiPicker");
            if (picker) picker.style.display = "none";
        }
    });

    // 上传表情按钮
    $("#stickerUploadBtn").addEventListener("click", () => {
        $("#stickerFileInput").click();
    });

    // 表情文件选择后上传
    $("#stickerFileInput").addEventListener("change", () => {
        const file = $("#stickerFileInput").files[0];
        if (!file) return;
        uploadSticker(file);
        $("#stickerFileInput").value = "";
    });

    // 图片右键菜单 — 添加到表情
    document.getElementById("imageCtxMenu")?.addEventListener("click", async (e) => {
        const item = e.target.closest(".ctx-menu-item");
        if (!item || !ctxMenuTarget) return;
        hideImageCtxMenu();
        await addStickerFromMessage(ctxMenuTarget.msgId);
    });

    // 点击其他地方关闭右键菜单
    document.addEventListener("click", (e) => {
        if (!e.target.closest("#imageCtxMenu")) hideImageCtxMenu();
    });

    // 图片/文件按钮
    $("#imageBtn").addEventListener("click", () => $("#imageInput").click());
    $("#fileBtn").addEventListener("click", () => $("#fileInput").click());

    // 图片选择后上传
    $("#imageInput").addEventListener("change", async () => {
        const file = $("#imageInput").files[0];
        if (!file) return;
        if (file.size > 10 * 1024 * 1024) { alert("图片大小不能超过 10MB"); $("#imageInput").value = ""; return; }
        showSendingPlaceholder("图片上传中...");
        showSendingPlaceholder("图片上传中...");
        const form = new FormData(); form.append("file", file);
        let sent = false;
        try {
            const resp = await fetch("/api/upload/image", { method: "POST", headers: { "Authorization": "Bearer " + token }, body: form });
            if (resp.ok) {
                const body = await resp.json();
                removeSendingPlaceholder();
                if (body.code === 0) { sendRawMessage(body.data.url, "image"); sent = true; }
                else { alert(body.message); }
            }
        } catch(e) {}
        if (sent) { $("#imageInput").value = ""; return; }
        // 失败走 WebSocket
        const reader = new FileReader();
        reader.onload = () => {
            removeSendingPlaceholder();
            const b64 = reader.result.split(",")[1];
            if (ws?.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ event: "file.upload", conversation_id: currentConv, filename: file.name, data: b64, message_type: "image" }));
            } else { alert("连接断开，请重试"); }
        };
        reader.onerror = () => { removeSendingPlaceholder(); alert("读取失败"); };
        reader.readAsDataURL(file);
        $("#imageInput").value = "";
    });

    // 文件选择后上传
    $("#fileInput").addEventListener("change", () => {
        const file = $("#fileInput").files[0];
        if (file) uploadAndSendFile(file);
        $("#fileInput").value = "";
    });

    // 上滑加载更多消息（防抖防止重复加载）
    let loadingMore = false;
    $("#messageList").addEventListener("scroll", () => {
        if (loadingMore) return;
        const ml = $("#messageList");
        if (ml.scrollTop < 60 && window._loadBefore && currentConv) {
            loadingMore = true;
            loadMessages(currentConv, true).finally(() => { loadingMore = false; });
        }
        // 回到底部按钮：离底部超过300px时显示
        const distToBottom = ml.scrollHeight - ml.scrollTop - ml.clientHeight;
        const jb = $("#jumpBottom");
        if (jb) {
            if (distToBottom > 300) { jb.style.display = "flex"; }
            else { jb.style.display = "none"; unreadJumpCount = 0; updateJumpBadge(); }
        }
    });

    // 消息弹出菜单（hover ⋯ 按钮 → 点击弹出）
    let activePopover = null;

    function showMsgPopover(btn, msgId, content, senderName, isMine) {
        hideMsgPopover();
        const pop = document.createElement("div");
        pop.className = "msg-popover";
        let html = '';
        if (content) {
            html += `<div class="msg-pop-item" data-act="reply">↩ 回复</div>`;
            html += `<div class="msg-pop-item" data-act="copy">📋 复制</div>`;
        }
        if (isMine && content) {
            html += `<div class="msg-pop-item danger" data-act="recall">↶ 撤回</div>`;
        }
        pop.innerHTML = html;
        pop.onclick = (e) => {
            const act = e.target.closest(".msg-pop-item")?.dataset.act;
            if (!act) return;
            if (act === "copy") navigator.clipboard.writeText(content).catch(() => {});
            else if (act === "reply") setReplyTarget(msgId, senderName, content.substring(0, 60));
            else if (act === "recall") { hideMsgPopover(); recallMessage(msgId); return; }
            hideMsgPopover();
        };
        btn.parentNode.appendChild(pop);
        activePopover = pop;
        // 确保不超出屏幕
        const rect = pop.getBoundingClientRect();
        if (rect.right > window.innerWidth) pop.style.right = "0";
        if (rect.bottom > window.innerHeight) { pop.style.top = "auto"; pop.style.bottom = "28px"; }
    }

    function hideMsgPopover() {
        if (activePopover) { activePopover.remove(); activePopover = null; }
    }

    document.addEventListener("click", (e) => {
        if (e.target.closest(".msg-more-btn")) {
            const btn = e.target.closest(".msg-more-btn");
            e.stopPropagation();
            showMsgPopover(btn, btn.dataset.msgId, btn.dataset.msgContent, btn.dataset.msgSender, btn.dataset.msgMine === "1");
            return;
        }
        if (!e.target.closest(".msg-popover")) hideMsgPopover();
    });

    // 消息重试（点击失败状态）
    $("#messageList").addEventListener("click", (e) => {
        const failedEl = e.target.closest(".msg-status.failed");
        if (failedEl) {
            const row = failedEl.closest(".msg-row");
            if (row && row.id && row.id.startsWith("msg-c")) retryMessage(row.id.replace("msg-", ""));
        }
    });

    // @all 快捷按钮
    $("#atAllBtn").addEventListener("click", () => {
        if (!currentConv) return;
        const input = $("#msgInput");
        input.value = input.value + "@all ";
        input.focus();
    });

    // 输入状态发送（防抖）
    let typingDebounce = null;
    let typingSent = false;
    $("#msgInput").addEventListener("input", () => {
        if (!typingSent && currentConv) {
            sendTyping("start");
            typingSent = true;
        }
        clearTimeout(typingDebounce);
        typingDebounce = setTimeout(() => {
            if (typingSent) sendTyping("stop");
            typingSent = false;
        }, 2000);
    });

    // 跳到底部按钮
    $("#jumpBottom").addEventListener("click", jumpToBottom);

    // 拖拽上传文件
    const chatMain = $("#chatMain");
    chatMain.addEventListener("dragover", (e) => { e.preventDefault(); e.stopPropagation(); });
    chatMain.addEventListener("dragenter", (e) => { e.preventDefault(); e.stopPropagation(); });
    chatMain.addEventListener("drop", (e) => {
        e.preventDefault(); e.stopPropagation();
        if (!currentConv) { alert("请先选择一个会话"); return; }
        const files = e.dataTransfer.files;
        if (files.length > 0) {
            for (const file of files) {
                if (file.type.startsWith("image/")) uploadAndSendFile(file);
                else if (file.size < 50 * 1024 * 1024) uploadAndSendFile(file);
                else alert("文件 " + file.name + " 超过 50MB 限制");
            }
        }
    });


    // 好友搜索
    let searchTimer;
    $("#searchUserInput").addEventListener("input", (e) => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => searchUsers(e.target.value.trim()), 300);
    });
    document.addEventListener("click", (e) => {
        if (!e.target.closest("#searchUserInput") && !e.target.closest("#searchResults")) {
            $("#searchResults").style.display = "none";
        }
    });

    // 搜索列表点击
    $("#searchResults").addEventListener("click", (e) => {
        const btn = e.target.closest("[data-action]");
        if (!btn) return;
        const uid = btn.dataset.userId;
        const uname = btn.dataset.username;
        const action = btn.dataset.action;
        if (action === "chat") {
            startSingleChat(uid, uname);
            $("#searchResults").style.display = "none";
            $("#searchUserInput").value = "";
        } else {
            addFriend(uid, uname, btn);
        }
    });

    // 好友请求按钮
    $("#friendRequestsBtn").addEventListener("click", openFriendRequestsModal);

    // 好友请求操作（接受/拒绝）——在 modal 内
    $("#friendRequestsList").addEventListener("click", (e) => {
        const acceptBtn = e.target.closest(".btn-accept");
        const rejectBtn = e.target.closest(".btn-reject");
        if (acceptBtn) handleFriendAction(acceptBtn.dataset.requestId, "accept");
        if (rejectBtn) handleFriendAction(rejectBtn.dataset.requestId, "reject");
    });

    // 退出群聊
    $("#leaveBtn").addEventListener("click", async () => {
        if (!currentConv) return;
        if (!confirm("确定退出这个群聊吗？")) return;
        try {
            const resp = await fetch(`/api/conversations/${currentConv}/leave`, {
                method: "POST", headers: apiHeaders(),
            });
            const body = await resp.json();
            if (body.code === 0) {
                alert(body.message);
                currentConv = null;
                $("#chatWindow").style.display = "none";
                $("#chatPlaceholder").style.display = "flex";
                loadConversations();
            } else {
                alert(body.message);
            }
        } catch (err) {
            alert("退出失败");
        }
    });

    // 解散群聊
    $("#dissolveBtn").addEventListener("click", async () => {
        if (!currentConv) return;
        if (!confirm("确定解散群聊吗？此操作不可撤销。")) return;
        try {
            const resp = await fetch(`/api/conversations/${currentConv}/dissolve`, {
                method: "POST", headers: apiHeaders(),
            });
            const body = await resp.json();
            if (body.code === 0) {
                alert(body.message);
                const dissolvedId = currentConv;
                currentConv = null;
                delete msgCache[dissolvedId];
                $("#chatWindow").style.display = "none";
                $("#chatPlaceholder").style.display = "flex";
                $("#messageList").querySelectorAll(".msg-row,.msg-system").forEach(e=>e.remove());
                loadConversations();
            } else { alert(body.message); }
        } catch (err) { alert("操作失败"); }
    });

    // 好友列表点击
    $("#friendList").addEventListener("click", (e) => {
        // 删除按钮不触发聊天
        if (e.target.closest(".btn-delete-friend")) {
            e.stopPropagation();
            const friendId = e.target.closest(".btn-delete-friend").dataset.friendId;
            if (confirm("确定删除该好友吗？")) {
                deleteFriend(friendId);
            }
            return;
        }
        const item = e.target.closest(".friend-item");
        if (!item) return;
        startSingleChat(item.dataset.friendId, item.dataset.friendName);
    });

    // 添加成员
    $("#addMemberBtn").addEventListener("click", addMemberByUsername);
    $("#addMemberInput").addEventListener("keydown", (e) => {
        if (e.key === "Enter") addMemberByUsername();
    });

    // 移除/设置管理员
    $("#memberList").addEventListener("click", (e) => {
        const removeBtn = e.target.closest(".btn-remove-member");
        const adminBtn = e.target.closest(".btn-set-admin");
        if (removeBtn) removeMember(removeBtn.dataset.userId);
        if (adminBtn) toggleAdmin(adminBtn.dataset.userId, adminBtn.dataset.role);
    });

async function toggleAdmin(userId, currentRole) {
    const newRole = currentRole === "admin" ? "member" : "admin";
    const label = newRole === "admin" ? "设为管理员" : "取消管理员";
    if (!confirm(`确定${label}吗？`)) return;
    try {
        const resp = await fetch(`/api/conversations/${currentConv}/members/role`, {
            method: "POST", headers: apiHeaders(),
            body: JSON.stringify({ user_id: userId, role: newRole }),
        });
        const body = await resp.json();
        if (body.code === 0) loadMembers(currentConv);
        else alert(body.message);
    } catch (err) { alert("操作失败"); }
}

    // 刷新好友列表
    $("#refreshFriendsBtn").addEventListener("click", loadFriendList);

    // 删除私聊
    $("#deleteChatBtn").addEventListener("click", async () => {
        if (!currentConv) return;
        if (!confirm("确定删除这个会话吗？")) return;
        try {
            const resp = await fetch(`/api/conversations/${currentConv}/dissolve`, {
                method: "POST", headers: apiHeaders(),
            });
            const body = await resp.json();
            if (body.code === 0) {
                alert(body.message);
                currentConv = null;
                $("#chatWindow").style.display = "none";
                $("#chatPlaceholder").style.display = "flex";
                loadConversations();
            } else {
                alert(body.message);
            }
        } catch (err) {
            alert("删除失败");
        }
    });

    // ─── 聊天背景 ───
    $("#bgSettingsBtn").addEventListener("click", (e) => {
        e.stopPropagation();
        const p = document.getElementById("bgPicker");
        p.style.display = p.style.display === "none" ? "block" : "none";
    });
    document.addEventListener("click", (e) => {
        if (!e.target.closest("#bgSettingsBtn") && !e.target.closest("#bgPicker")) {
            const p = document.getElementById("bgPicker");
            if (p) p.style.display = "none";
        }
    });

    // ─── 搜索 ───
    $("#searchBtn").addEventListener("click", openSearchBar);

    $("#searchBarClose").addEventListener("click", closeSearchBar);

    $("#searchMsgInput").addEventListener("input", () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => doSearch(true), 300);
    });

    $("#searchMsgInput").addEventListener("keydown", (e) => {
        if (e.key === "Escape") { closeSearchBar(); }
    });

    $("#searchAllConvs").addEventListener("change", () => doSearch(true));

    $("#searchLoadMore").addEventListener("click", () => doSearch(false));

    // 点击搜索栏外关闭下拉
    document.addEventListener("click", (e) => {
        if (!e.target.closest("#searchBar")) {
            document.getElementById("searchDropdown").style.display = "none";
        }
    });

    // ─── 头像点击添加好友 ───
    let avatarTooltip = null;

    function showAvatarTooltip(avatar, userId, displayName) {
        if (userId === user.id) return;
        if (friendIds.has(userId)) return;

        hideAvatarTooltip();
        const rect = avatar.getBoundingClientRect();

        const tip = document.createElement("div");
        tip.className = "avatar-tooltip";
        tip.innerHTML = `
            <span>${escapeHtml(displayName || "用户")}</span>
            <button class="avatar-tooltip-btn" id="avatarAddFriendBtn">+ 添加好友</button>
        `;
        tip.style.position = "fixed";
        tip.style.left = rect.right + 8 + "px";
        tip.style.top = rect.top + "px";
        tip.dataset.userId = userId;
        document.body.appendChild(tip);
        avatarTooltip = tip;

        tip.querySelector("#avatarAddFriendBtn").addEventListener("click", async (ev) => {
            ev.stopPropagation();
            const btn = ev.target;
            btn.textContent = "发送中...";
            btn.disabled = true;
            try {
                const resp = await fetch("/api/users/profile/" + encodeURIComponent(userId), { headers: apiHeaders() });
                const body = await resp.json();
                if (body.code === 0 && body.data) {
                    const r2 = await fetch("/api/friends/request", {
                        method: "POST", headers: apiHeaders(),
                        body: JSON.stringify({ friend_username: body.data.username }),
                    });
                    const b2 = await r2.json();
                    if (b2.code === 0) {
                        btn.textContent = "已发送";
                        btn.className = "avatar-tooltip-btn sent";
                    } else {
                        btn.textContent = b2.message || "失败";
                        setTimeout(() => hideAvatarTooltip(), 1000);
                    }
                } else {
                    btn.textContent = "用户不存在";
                }
            } catch (err) {
                btn.textContent = "失败";
            }
        });
    }

    function hideAvatarTooltip() {
        if (avatarTooltip) { avatarTooltip.remove(); avatarTooltip = null; }
    }

    // 头像点击添加好友（成员列表 + 消息区）
    document.addEventListener("click", (e) => {
        const memberAvatar = e.target.closest(".member-avatar");
        const msgAvatar = e.target.closest(".msg-avatar");
        const avatar = memberAvatar || msgAvatar;

        if (!avatar) {
            // 点击的不是头像，关闭 tooltip（除非点在 tooltip 内）
            if (!e.target.closest(".avatar-tooltip")) hideAvatarTooltip();
            return;
        }

        let userId, displayName;
        if (memberAvatar) {
            const memberItem = avatar.closest("[data-member-id]");
            if (!memberItem) return;
            userId = memberItem.dataset.memberId;
            const nameEl = memberItem.querySelector(".member-name");
            displayName = nameEl ? nameEl.textContent : "";
        } else {
            const msgRow = avatar.closest("[data-sender-id]");
            if (!msgRow) return;
            userId = msgRow.dataset.senderId;
            const senderEl = msgRow.querySelector(".msg-sender");
            displayName = senderEl ? senderEl.textContent : "";
        }

        showAvatarTooltip(avatar, userId, displayName);
        e.stopPropagation();
    }, true);
}


// ─── Modal Helpers ───
function openModal(id) {
    const el = document.getElementById(id);
    el.style.display = "flex";
    // 重置表单
    el.querySelectorAll(".form-error, .form-success").forEach(e => e.style.display = "none");
    el.querySelectorAll("input[type=text], input[type=number]").forEach(i => i.value = "");
    const sel = el.querySelector("select");
    if (sel) sel.value = "code";
}
function closeModal(id) {
    document.getElementById(id).style.display = "none";
}

// ─── Friend System ───

async function loadFriendRequests() {
    try {
        const resp = await fetch("/api/friends/requests", { headers: apiHeaders() });
        const body = await resp.json();
        const requests = body.data || [];
        const badge = $("#requestBadge");
        if (requests.length > 0) {
            badge.textContent = requests.length;
            badge.style.display = "inline-flex";
        } else {
            badge.style.display = "none";
        }
    } catch (err) {
        console.error("加载好友请求失败", err);
    }
}

async function searchUsers(query) {
    if (!query || query.length < 1) {
        $("#searchResults").style.display = "none";
        return;
    }
    try {
        const resp = await fetch("/api/users/search?q=" + encodeURIComponent(query), { headers: apiHeaders() });
        const body = await resp.json();
        const users = body.data || [];
        const container = $("#searchResults");
        if (users.length === 0) {
            container.innerHTML = '<div class="search-item" style="color:#ccc">未找到用户</div>';
        } else {
            container.innerHTML = users.map(u => {
                let btnHtml;
                if (u.friend_status === "accepted") {
                    btnHtml = `<button class="btn-add-friend chat" data-action="chat" data-user-id="${u.id}" data-username="${escapeHtml(u.display_name)}">发消息</button>`;
                } else if (u.friend_status === "pending") {
                    btnHtml = `<button class="btn-add-friend pending">已发送</button>`;
                } else {
                    btnHtml = `<button class="btn-add-friend" data-action="add" data-user-id="${u.id}" data-username="${escapeHtml(u.username)}">+ 好友</button>`;
                }
                return `
                <div class="search-item">
                    <div>
                        <div class="search-item-name">${escapeHtml(u.display_name)}</div>
                        <div class="search-item-username">${escapeHtml(u.username)}</div>
                    </div>
                    ${btnHtml}
                </div>`;
            }).join("");
        }
        container.style.display = "block";
    } catch (err) {
        console.error("搜索失败", err);
    }
}

async function loadFriendList() {
    try {
        const resp = await fetch("/api/friends", { headers: apiHeaders() });
        const body = await resp.json();
        const friends = body.data || [];
        friendIds.clear();
        friends.forEach(f => friendIds.add(f.user_id));
        $("#friendCount").textContent = `(${friends.length})`;
        const container = $("#friendList");
        if (friends.length === 0) {
            container.innerHTML = '<div class="empty-state" style="font-size:12px;padding:12px">暂无好友</div>';
        } else {
            container.innerHTML = friends.map(f => `
                <div class="friend-item" data-friend-id="${f.user_id}" data-member-id="${f.user_id}" data-friend-name="${escapeHtml(f.display_name)}" title="点击发消息">
                    <div class="friend-item-avatar">${avatarImg(f.avatar_url, f.display_name[0], 32, 32, '50%', f.user_id)}</div>
                    <span class="friend-item-name">${escapeHtml(f.display_name)}</span>
                    <span class="friend-item-online${f.online ? " online" : " off"}"></span>
                    <button class="btn-delete-friend" data-friend-id="${f.user_id}" title="删除好友">×</button>
                </div>
            `).join("");
        }
    } catch (err) {
        console.error("加载好友列表失败", err);
    }
}

async function startSingleChat(friendId, friendName) {
    try {
        const resp = await fetch("/api/conversations/single", {
            method: "POST", headers: apiHeaders(),
            body: JSON.stringify({ friend_id: friendId }),
        });
        const body = await resp.json();
        if (body.code === 0) {
            openConversation(body.data.conversation_id, body.data.name);
        } else {
            alert(body.message);
        }
    } catch (err) {
        console.error("创建会话失败", err);
    }
}

async function addFriend(userId, username, btn) {
    btn.textContent = "发送中...";
    btn.disabled = true;
    try {
        const resp = await fetch("/api/friends/request", {
            method: "POST", headers: apiHeaders(),
            body: JSON.stringify({ friend_username: username }),
        });
        const body = await resp.json();
        if (body.code === 0) {
            btn.textContent = "已发送";
            btn.className = "btn-add-friend pending";
        } else {
            alert(body.message);
            btn.textContent = "+ 好友";
            btn.disabled = false;
        }
    } catch (err) {
        btn.textContent = "+ 好友";
        btn.disabled = false;
    }
}

async function openFriendRequestsModal() {
    try {
        const resp = await fetch("/api/friends/requests", { headers: apiHeaders() });
        const body = await resp.json();
        const requests = body.data || [];
        const container = $("#friendRequestsList");
        if (requests.length === 0) {
            container.innerHTML = '<div class="empty-state">暂无好友请求</div>';
        } else {
            container.innerHTML = requests.map(r => `
                <div class="friend-request-item">
                    <div class="friend-request-info">
                        <div class="member-avatar">${r.display_name[0]}</div>
                        <div>
                            <div style="font-weight:500;font-size:14px">${escapeHtml(r.display_name)}</div>
                            <div style="font-size:11px;color:#999">@${escapeHtml(r.username)}</div>
                        </div>
                    </div>
                    <div class="friend-request-actions">
                        <button class="btn-accept" data-request-id="${r.request_id}">接受</button>
                        <button class="btn-reject" data-request-id="${r.request_id}">拒绝</button>
                    </div>
                </div>
            `).join("");
        }
        openModal("friendRequestsModal");
    } catch (err) {
        console.error("加载好友请求失败", err);
    }
}

async function handleFriendAction(requestId, action) {
    try {
        const resp = await fetch("/api/friends/" + action, {
            method: "POST", headers: apiHeaders(),
            body: JSON.stringify({ request_id: requestId }),
        });
        const body = await resp.json();
        if (body.code === 0) {
            closeModal("friendRequestsModal");
            loadFriendRequests();
            loadFriendList();
            loadConversations();
        } else {
            alert(body.message);
        }
    } catch (err) {
        console.error("操作失败", err);
    }
}

// ─── 群公告 ───
async function loadAnnouncement(convId) {
    try {
        const r = await fetch(`/api/conversations/${convId}/announcement`, { headers: apiHeaders() });
        const b = await r.json();
        if (b.data) {
            const bar = document.getElementById("announceBar");
            const text = document.getElementById("announceText");
            if (bar && text) {
                if (b.data.announcement) {
                    text.textContent = b.data.announcement;
                    bar.style.display = "flex";
                } else { bar.style.display = "none"; }
                // 双击群主可编辑
                if (b.data.can_edit) {
                    bar.title = "双击编辑公告";
                    bar.ondblclick = async () => {
                        const ann = prompt("编辑群公告", b.data.announcement);
                        if (ann !== null) {
                            await fetch(`/api/conversations/${convId}/announcement`, {
                                method: "POST", headers: apiHeaders(),
                                body: JSON.stringify({ announcement: ann }),
                            });
                            loadAnnouncement(convId);
                        }
                    };
                }
            }
        }
    } catch(e) {}
}

// 公告关闭
document.addEventListener("DOMContentLoaded", () => {
    const closeBtn = document.getElementById("announceClose");
    if (closeBtn) closeBtn.addEventListener("click", () => {
        document.getElementById("announceBar").style.display = "none";
    });
});

// ─── 消息搜索 ───
let searchIdx = 0;
function searchMessages() {
    const q = prompt("搜索消息关键词");
    if (!q) return;
    const msgs = document.querySelectorAll(".msg-bubble");
    if (!msgs.length) { alert("没有可搜索的消息"); return; }
    // 清除旧高亮
    msgs.forEach(m => m.style.background = "");
    const matches = [];
    msgs.forEach((m, i) => {
        if (m.textContent.toLowerCase().includes(q.toLowerCase())) matches.push(i);
    });
    if (!matches.length) { alert("未找到匹配消息"); return; }
    searchIdx = searchIdx >= matches.length ? 0 : searchIdx;
    const tgt = msgs[matches[searchIdx]];
    tgt.scrollIntoView({ behavior: "smooth", block: "center" });
    tgt.style.background = "#fef08a";
    searchIdx++;
    if (searchIdx >= matches.length && matches.length > 1) {
        setTimeout(() => alert("已是最后一个匹配项，再次搜索从头开始"), 500);
        searchIdx = 0;
    }
}

function escapeHtml(str) {
    const div = document.createElement("div");
    div.textContent = str;
    return div.innerHTML;
}

// ─── 表情包（Sticker）───────────────────────────────────────

async function loadStickers() {
    try {
        const resp = await fetch("/api/stickers", { headers: apiHeaders() });
        const body = await resp.json();
        if (body.code === 0) {
            stickerCache = body.data || [];
            renderStickerPanel();
        }
    } catch (err) {
        console.error("加载表情包失败", err);
    }
}

function renderStickerPanel() {
    const grid = document.getElementById("stickerGrid");
    if (!grid) return;

    if (!stickerCache.length) {
        grid.innerHTML = '<div class="sticker-empty">点击"+ 上传表情"添加表情包</div>';
        return;
    }

    grid.innerHTML = stickerCache.map(s => `
        <div class="sticker-item" data-sticker-id="${s.id}" data-sticker-url="${escapeHtml(s.url)}" title="${escapeHtml(s.name || '表情')}">
            <img src="${escapeHtml(s.url)}" alt="${escapeHtml(s.name || '')}" loading="lazy">
            <button class="sticker-delete" data-sticker-id="${s.id}" title="删除">×</button>
        </div>
    `).join("");

    // 点击发送表情
    grid.querySelectorAll(".sticker-item").forEach(item => {
        item.addEventListener("click", (e) => {
            if (e.target.closest(".sticker-delete")) return;
            sendSticker(item.dataset.stickerUrl);
            document.getElementById("emojiPicker").style.display = "none";
        });
    });

    // 删除按钮
    grid.querySelectorAll(".sticker-delete").forEach(btn => {
        btn.addEventListener("click", (e) => {
            e.stopPropagation();
            deleteSticker(btn.dataset.stickerId);
        });
    });
}

function sendSticker(url) {
    if (!currentConv) return;
    sendRawMessage(url, "sticker");
}

async function uploadSticker(file) {
    if (file.size > 5 * 1024 * 1024) { alert("表情大小不能超过 5MB"); return; }
    const form = new FormData();
    form.append("file", file);
    try {
        const resp = await fetch("/api/stickers/upload", {
            method: "POST", headers: { "Authorization": "Bearer " + token }, body: form
        });
        const body = await resp.json();
        if (body.code === 0) {
            loadStickers();
        } else {
            alert(body.message || "上传失败");
        }
    } catch (err) {
        alert("上传失败");
    }
}

async function addStickerFromMessage(msgId) {
    try {
        const resp = await fetch("/api/stickers/add-from-message", {
            method: "POST", headers: apiHeaders(),
            body: JSON.stringify({ message_id: msgId }),
        });
        const body = await resp.json();
        if (body.code === 0) {
            loadStickers();
            alert("已添加到表情包");
        } else {
            alert(body.message || "添加失败");
        }
    } catch (err) {
        alert("添加失败");
    }
}

async function deleteSticker(stickerId) {
    if (!confirm("确定删除这个表情吗？")) return;
    try {
        const resp = await fetch(`/api/stickers/${encodeURIComponent(stickerId)}`, {
            method: "DELETE", headers: apiHeaders(),
        });
        const body = await resp.json();
        if (body.code === 0) {
            stickerCache = stickerCache.filter(s => s.id !== stickerId);
            renderStickerPanel();
        } else {
            alert(body.message || "删除失败");
        }
    } catch (err) {
        alert("删除失败");
    }
}

function showImageCtxMenu(e, msgId, imageUrl) {
    e.preventDefault();
    const menu = document.getElementById("imageCtxMenu");
    if (!menu) return;
    ctxMenuTarget = { msgId, imageUrl };
    menu.style.display = "block";
    menu.style.left = e.clientX + "px";
    menu.style.top = e.clientY + "px";
}

function hideImageCtxMenu() {
    const menu = document.getElementById("imageCtxMenu");
    if (menu) menu.style.display = "none";
    ctxMenuTarget = null;
}

// ─── 消息搜索 ───────────────────────────────────────────────

let searchTimer = null;
let searchCursor = null;
let searchHasMore = false;
let searchLoading = false;

function openSearchBar() {
    const bar = document.getElementById("searchBar");
    bar.style.display = "block";
    document.getElementById("searchMsgInput").value = "";
    document.getElementById("searchDropdown").style.display = "none";
    document.getElementById("searchDropdownList").innerHTML = "";
    document.getElementById("searchDropdownFooter").style.display = "none";
    document.getElementById("searchAllConvs").checked = false;
    searchCursor = null;
    searchHasMore = false;
    setTimeout(() => document.getElementById("searchMsgInput").focus(), 50);
}

function closeSearchBar() {
    document.getElementById("searchBar").style.display = "none";
    document.getElementById("searchDropdown").style.display = "none";
}

async function doSearch(reset) {
    const q = document.getElementById("searchMsgInput").value.trim();
    const dropdown = document.getElementById("searchDropdown");
    const listEl = document.getElementById("searchDropdownList");
    const footerEl = document.getElementById("searchDropdownFooter");
    const totalEl = document.getElementById("searchTotal");

    if (!q) {
        dropdown.style.display = "none";
        return;
    }

    if (reset) {
        searchCursor = null;
        searchHasMore = false;
        listEl.innerHTML = "";
    }

    if (searchLoading) return;
    searchLoading = true;

    if (reset) {
        listEl.innerHTML = '<div class="search-item-loading">搜索中...</div>';
        dropdown.style.display = "block";
        footerEl.style.display = "none";
    }

    try {
        let url = `/api/search?q=${encodeURIComponent(q)}&limit=10`;
        if (!document.getElementById("searchAllConvs").checked && currentConv) {
            url += `&conv_id=${encodeURIComponent(currentConv)}`;
        }
        if (searchCursor) {
            url += `&before=${encodeURIComponent(searchCursor)}`;
        }

        const resp = await fetch(url, { headers: apiHeaders() });
        const body = await resp.json();

        if (body.code !== 0) {
            if (reset) listEl.innerHTML = `<div class="search-item-empty">${escapeHtml(body.message || "搜索失败")}</div>`;
            return;
        }

        const data = body.data;
        searchHasMore = data.has_more;
        searchCursor = data.next_cursor;

        if (reset) listEl.innerHTML = "";

        if (!data.messages || data.messages.length === 0) {
            if (reset) listEl.innerHTML = '<div class="search-item-empty">未找到相关消息</div>';
            totalEl.textContent = "0 条结果";
            footerEl.style.display = "block";
            return;
        }

        const frag = document.createDocumentFragment();
        data.messages.forEach(m => {
            frag.appendChild(renderSearchItem(m, q));
        });
        listEl.appendChild(frag);

        // 移除加载提示
        const loader = listEl.querySelector(".search-item-loading");
        if (loader) loader.remove();

        // 底部信息
        totalEl.textContent = `共 ${data.total} 条`;
        document.getElementById("searchLoadMore").style.display = searchHasMore ? "inline" : "none";
        footerEl.style.display = "block";

    } catch (err) {
        console.error("搜索失败", err);
        if (reset) listEl.innerHTML = '<div class="search-item-empty">搜索失败，请重试</div>';
    } finally {
        searchLoading = false;
    }
}

function renderSearchItem(m, keyword) {
    const el = document.createElement("div");
    el.className = "search-item";
    el.onclick = () => jumpToMessage(m.id, m.conversation_id);

    // 头像
    const avatarDiv = document.createElement("div");
    avatarDiv.className = "search-item-avatar";
    if (m.sender_avatar) {
        const img = document.createElement("img");
        img.src = m.sender_avatar;
        img.style.cssText = "width:100%;height:100%;object-fit:cover;border-radius:50%";
        avatarDiv.appendChild(img);
    } else {
        avatarDiv.textContent = (m.sender_name || "?")[0];
    }

    // 正文
    const bodyDiv = document.createElement("div");
    bodyDiv.className = "search-item-body";

    const headerDiv = document.createElement("div");
    headerDiv.className = "search-item-header";

    const senderSpan = document.createElement("span");
    senderSpan.className = "search-item-sender";
    senderSpan.textContent = m.sender_name || "未知";

    const convSpan = document.createElement("span");
    convSpan.className = "search-item-conv";
    convSpan.textContent = m.conversation_name || "";

    const timeSpan = document.createElement("span");
    timeSpan.className = "search-item-time";
    timeSpan.textContent = timeFmt(m.created_at);

    headerDiv.appendChild(senderSpan);
    headerDiv.appendChild(convSpan);
    headerDiv.appendChild(timeSpan);

    const contentDiv = document.createElement("div");
    contentDiv.className = "search-item-content";

    // 图片消息显示缩略图
    if (m.message_type === "image") {
        const img = document.createElement("img");
        img.src = m.content;
        img.className = "search-item-image";
        img.onerror = function() { this.style.display = "none"; };
        el.appendChild(img);
        contentDiv.textContent = "[图片]";
    } else if (m.message_type === "sticker") {
        const img = document.createElement("img");
        img.src = m.content;
        img.className = "search-item-image";
        img.onerror = function() { this.style.display = "none"; };
        el.appendChild(img);
        contentDiv.textContent = "[表情包]";
    } else if (m.message_type === "file") {
        contentDiv.textContent = m.preview || "[文件]";
    } else {
        contentDiv.innerHTML = highlightText(m.preview || m.content, keyword);
    }

    bodyDiv.appendChild(headerDiv);
    bodyDiv.appendChild(contentDiv);
    el.appendChild(avatarDiv);
    el.appendChild(bodyDiv);

    return el;
}

function highlightText(text, keyword) {
    if (!keyword) return escapeHtml(text);
    const escaped = escapeHtml(text);
    const escapedKw = escapeHtml(keyword);
    const re = new RegExp(`(${escapedKw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`, "gi");
    return escaped.replace(re, '<span class="highlight">$1</span>');
}

async function jumpToMessage(msgId, convId) {
    closeSearchBar();
    if (currentConv !== convId) {
        await openConversation(convId, "");
    }
    const msgEl = document.getElementById("msg-" + msgId);
    if (msgEl) {
        msgEl.scrollIntoView({ behavior: "smooth", block: "center" });
        msgEl.style.transition = "background 0.6s";
        msgEl.style.background = "#fff3b0";
        setTimeout(() => { msgEl.style.background = ""; }, 2000);
    }
}

// 搜索下拉滚动加载更多
document.addEventListener("DOMContentLoaded", function() {
    const listEl = document.getElementById("searchDropdownList");
    if (listEl) {
        listEl.addEventListener("scroll", function() {
            if (!searchHasMore || searchLoading) return;
            const { scrollTop, scrollHeight, clientHeight } = listEl;
            if (scrollHeight - scrollTop - clientHeight < 40) {
                doSearch(false);
            }
        });
    }
    // 初始化聊天背景
    initBackgroundPicker();
    renderChatBackground(loadChatBackground());
});

// ═══ 聊天背景设置 ═══
const BG_PRESETS = [
    { name: "默认", css: "", color: "#f7f8fb" },
    { name: "纯白", css: "#ffffff", color: "#ffffff" },
    { name: "暖米", css: "#faf6f0", color: "#faf6f0" },
    { name: "雾蓝", css: "#f2f5fa", color: "#f2f5fa" },
    { name: "浅粉", css: "#fef5f9", color: "#fef5f9" },
    { name: "淡绿", css: "#f4faf6", color: "#f4faf6" },
    { name: "浅紫", css: "#f8f5fc", color: "#f8f5fc" },
    { name: "深灰", css: "#2c2c3a", color: "#2c2c3a" },
];
const BG_STORAGE_KEY = "chatBackground";

function initBackgroundPicker() {
    const container = document.getElementById("bgColors");
    if (!container) return;

    const current = loadChatBackground();
    const isCustomImg = current && current.startsWith("data:image");

    container.innerHTML = BG_PRESETS.map(p => {
        const isActive = !isCustomImg && ((!current && !p.css) || (current === p.css));
        const bgStyle = p.css ? `background:${p.css}` : "background:linear-gradient(180deg,#f7f8fb 0%,#f5f5f7 10%)";
        return `<div class="bg-color-swatch${isActive ? " active" : ""}"
                     style="${bgStyle}"
                     data-bg="${encodeURIComponent(p.css || '__default__')}"
                     title="${p.name}"></div>`;
    }).join("");

    // 如果当前是自定义图片，追加一个缩略图色块
    if (isCustomImg) {
        const imgSwatch = document.createElement("div");
        imgSwatch.className = "bg-color-swatch custom-img active";
        imgSwatch.style.backgroundImage = `url(${current})`;
        imgSwatch.title = "自定义图片";
        imgSwatch.dataset.bg = encodeURIComponent(current);
        container.appendChild(imgSwatch);
    }

    // 色块点击
    container.querySelectorAll(".bg-color-swatch").forEach(sw => {
        sw.addEventListener("click", () => {
            const bg = decodeURIComponent(sw.dataset.bg);
            applyChatBackground(bg === "__default__" ? "" : bg);
            initBackgroundPicker(); // 刷新选中态
        });
    });

    // 上传图片
    document.getElementById("bgUploadBtn").addEventListener("click", () => {
        document.getElementById("bgImageInput").click();
    });

    document.getElementById("bgImageInput").addEventListener("change", () => {
        const file = document.getElementById("bgImageInput").files[0];
        if (!file) return;
        if (file.size > 5 * 1024 * 1024) { alert("图片不能超过 5MB"); return; }
        const reader = new FileReader();
        reader.onload = () => {
            applyChatBackground(reader.result);
            initBackgroundPicker();
        };
        reader.readAsDataURL(file);
        document.getElementById("bgImageInput").value = "";
    });

    // 恢复默认
    document.getElementById("bgResetBtn").addEventListener("click", () => {
        applyChatBackground("");
        initBackgroundPicker();
    });
}

function applyChatBackground(bg) {
    if (bg) {
        localStorage.setItem(BG_STORAGE_KEY, bg);
    } else {
        localStorage.removeItem(BG_STORAGE_KEY);
    }
    renderChatBackground(bg);
}

function loadChatBackground() {
    return localStorage.getItem(BG_STORAGE_KEY) || "";
}

function renderChatBackground(bg) {
    const ml = document.getElementById("messageList");
    if (!ml) return;

    if (!bg) {
        ml.classList.remove("has-custom-bg");
        ml.style.background = "";
        ml.style.backgroundImage = "";
        return;
    }

    ml.classList.add("has-custom-bg");

    if (bg.startsWith("data:image")) {
        // 自定义图片
        ml.style.background = "";
        ml.style.backgroundImage = `url(${bg})`;
    } else {
        // 纯色
        ml.style.backgroundImage = "";
        ml.style.background = bg;
    }
}
