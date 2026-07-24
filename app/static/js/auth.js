const API = {
    async post(url, data) {
        const resp = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(data),
        });
        const body = await resp.json().catch(() => ({}));
        if (!resp.ok) {
            const msg = body.detail?.message || body.message || "请求失败";
            throw new Error(msg);
        }
        return body;
    },
};

function showError(id, msg) {
    const el = document.getElementById(id);
    el.textContent = msg;
    el.style.display = "block";
}

function hideError(id) {
    document.getElementById(id).style.display = "none";
}

// ─── Login ───
const loginForm = document.getElementById("loginForm");
if (loginForm) {
    loginForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        hideError("loginError");
        const btn = document.getElementById("loginBtn");
        btn.disabled = true;
        btn.textContent = "登录中...";

        try {
            const res = await API.post("/api/auth/login", {
                username: document.getElementById("username").value.trim(),
                password: document.getElementById("password").value,
            });
            sessionStorage.setItem("token", res.data.token);
            sessionStorage.setItem("user", JSON.stringify(res.data.user));
            window.location.href = "/chat";
        } catch (err) {
            showError("loginError", err.message);
        } finally {
            btn.disabled = false;
            btn.textContent = "登录";
        }
    });
}

// ─── Register ───
const registerForm = document.getElementById("registerForm");
if (registerForm) {
    registerForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        hideError("registerError");
        const btn = document.getElementById("registerBtn");
        btn.disabled = true;
        btn.textContent = "注册中...";

        try {
            await API.post("/api/auth/register", {
                username: document.getElementById("username").value.trim(),
                password: document.getElementById("password").value,
                display_name: document.getElementById("displayName").value.trim(),
            });
            // 注册成功跳转登录
            window.location.href = "/login?registered=1";
        } catch (err) {
            showError("registerError", err.message);
        } finally {
            btn.disabled = false;
            btn.textContent = "注册";
        }
    });
}
