const express = require("express");
const session = require("express-session");
const connectPgSimple = require("connect-pg-simple");
const { Pool } = require("pg");
const bcrypt = require("bcryptjs");
const { rateLimit } = require("express-rate-limit");

if (!process.env.DATABASE_URL || !process.env.SESSION_SECRET) {
    throw new Error("Database or session configuration is missing.");
}

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 10
});

const PgStore = connectPgSimple(session);

const sessionMiddleware = session({
    store: new PgStore({
        pool,
        tableName: "user_sessions",
        createTableIfMissing: true,
        ttl: 8 * 60 * 60
    }),
    name: "schoolqr.sid",
    secret: process.env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        maxAge: 8 * 60 * 60 * 1000
    }
});

const authRouter = express.Router();

const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 8,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
        success: false,
        message: "Too many login attempts. Please try again later."
    }
});

authRouter.post("/login", loginLimiter, async (req, res) => {
    try {
        const { username, password } = req.body || {};

        if (
            typeof username !== "string" ||
            typeof password !== "string" ||
            !username.trim() ||
            !password ||
            username.length > 100 ||
            password.length > 200
        ) {
            return res.status(400).json({
                success: false,
                message: "Enter a valid username and password."
            });
        }

        const result = await pool.query(
            `SELECT id, username, full_name, password_hash, role, active
             FROM school_users
             WHERE LOWER(username) = LOWER($1)
             LIMIT 1`,
            [username.trim()]
        );

        const user = result.rows[0];

        if (
            !user ||
            !user.active ||
            !(await bcrypt.compare(password, user.password_hash))
        ) {
            return res.status(401).json({
                success: false,
                message: "Incorrect username or password."
            });
        }

        await new Promise((resolve, reject) => {
            req.session.regenerate(error =>
                error ? reject(error) : resolve()
            );
        });

        req.session.user = {
            id: user.id,
            username: user.username,
            fullName: user.full_name,
            role: user.role
        };

        await new Promise((resolve, reject) => {
            req.session.save(error =>
                error ? reject(error) : resolve()
            );
        });

        res.json({
            success: true,
            message: "Login successful.",
            user: req.session.user
        });

    } catch (error) {
        console.error("Login failed:", error.code || "unknown");

        res.status(500).json({
            success: false,
            message: "Unable to complete login."
        });
    }
});

authRouter.get("/me", async (req, res) => {
    try {
        // Check student session first
        const student = req.session.student;

        if (student && student.id) {
            return res.json({
                success: true,
                user: {
                    id: student.id,
                    role: "student"
                }
            });
        }

        // Then check administrator or teacher session
        const user = req.session.user;

        if (!user) {
            return res.status(401).json({
                success: false,
                message: "Login required."
            });
        }

        const result = await pool.query(
            "SELECT id, username, full_name, role, active FROM school_users WHERE id = $1",
            [user.id]
        );

        if (!result.rows[0] || !result.rows[0].active) {
            req.session.destroy(() => {});

            return res.status(401).json({
                success: false,
                message: "Account is unavailable."
            });
        }

        res.json({
            success: true,
            user: {
                id: result.rows[0].id,
                username: result.rows[0].username,
                fullName: result.rows[0].full_name,
                role: result.rows[0].role
            }
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            message: "Unable to check login."
        });
    }
});

authRouter.post("/logout", (req, res) => {
    req.session.destroy(error => {
        if (error) {
            return res.status(500).json({
                success: false,
                message: "Logout failed."
            });
        }

        res.clearCookie("schoolqr.sid", {
            httpOnly: true,
            sameSite: "lax",
            secure: process.env.NODE_ENV === "production"
        });

        res.json({
            success: true,
            message: "Logged out successfully."
        });
    });
});

function requireRole(...allowedRoles) {
    return async (req, res, next) => {
        try {
            const user = req.session.user;

            if (!user) {
                return res.status(401).json({
                    success: false,
                    message: "Login required."
                });
            }

            const result = await pool.query(
                "SELECT role, active FROM school_users WHERE id = $1",
                [user.id]
            );

            const account = result.rows[0];

            if (!account || !account.active) {
                req.session.destroy(() => {});

                return res.status(401).json({
                    success: false,
                    message: "Account unavailable."
                });
            }

            if (!allowedRoles.includes(account.role)) {
                return res.status(403).json({
                    success: false,
                    message: "You do not have permission."
                });
            }

            next();

        } catch (error) {
            res.status(500).json({
                success: false,
                message: "Authorization check failed."
            });
        }
    };
}

module.exports = {
    pool,
    sessionMiddleware,
    authRouter,
    requireRole
};
