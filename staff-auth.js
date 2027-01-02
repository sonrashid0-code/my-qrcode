/* LearnerGrid staff-page session guard. Include in the <head> of staff-only pages. */
(function () {
    document.documentElement.classList.add("staff-auth-pending");
    const style = document.createElement("style");
    style.textContent = "html.staff-auth-pending body{visibility:hidden!important}";
    document.head.appendChild(style);

    const nextPath = window.location.pathname + window.location.search + window.location.hash;
    const loginUrl = "/staff-login.html?next=" + encodeURIComponent(nextPath);

    window.LearnerGridStaffReady = (async function () {
        try {
            const response = await fetch("/api/auth/me", {
                credentials: "same-origin",
                cache: "no-store"
            });
            if (!response.ok) {
                window.location.replace(loginUrl);
                return false;
            }
            const data = await response.json();
            const role = data && data.user && data.user.role;
            if (!["admin", "teacher"].includes(role)) {
                window.location.replace(loginUrl);
                return false;
            }
            window.LearnerGridStaffUser = data.user;
            document.documentElement.classList.remove("staff-auth-pending");
            const nav = document.querySelector(".navbar nav") || document.querySelector("nav");
            if (nav && !document.getElementById("learnerGridSignOut")) {
                const button = document.createElement("button");
                button.id = "learnerGridSignOut";
                button.type = "button";
                button.textContent = "Sign out";
                button.style.cssText = "margin-left:16px;padding:8px 12px;border:1px solid #48628b;border-radius:8px;background:#102443;color:#dceaff;cursor:pointer";
                button.addEventListener("click", async () => {
                    try { await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" }); }
                    finally { window.location.replace("/staff-login.html"); }
                });
                nav.appendChild(button);
            }
            return true;
        } catch (_) {
            window.location.replace(loginUrl);
            return false;
        }
    })();
})();
