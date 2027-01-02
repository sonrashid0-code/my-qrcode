// server.js
require("dotenv").config();
const express = require("express");
const fs = require("fs");
const path = require("path");
const multer = require("multer");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const { rateLimit } = require("express-rate-limit");
const {
    pool,
    sessionMiddleware,
    authRouter,
    requireRole
} = require("./auth");
const app = express();
app.set("trust proxy", 1);
const uploadDir = path.join(__dirname, "uploads");

if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
}

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 3 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const allowed = ["image/jpeg", "image/png", "image/webp"];
        if (!allowed.includes(file.mimetype)) {
            return cb(new Error("Only JPG, PNG and WEBP photos are allowed."));
        }
        cb(null, true);
    }
});

// Teacher profile photos remain in the private uploads folder in this release.
// Student photos are stored in Neon (school_student_photos) for persistence.
const teacherPhotoUpload = multer({
    storage: multer.diskStorage({
        destination: (req, file, cb) => cb(null, uploadDir),
        filename: (req, file, cb) => {
            const extensions = {
                "image/jpeg": ".jpg",
                "image/png": ".png",
                "image/webp": ".webp"
            };
            cb(null, "teacher-" + Date.now() + "-" +
                Math.round(Math.random() * 1E9) + extensions[file.mimetype]);
        }
    }),
    limits: { fileSize: 3 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const allowed = ["image/jpeg", "image/png", "image/webp"];
        if (!allowed.includes(file.mimetype)) {
            return cb(new Error("Only JPG, PNG and WEBP photos are allowed."));
        }
        cb(null, true);
    }
});

/* PRIVATE FILE ACCESS GUARD */
app.use((req, res, next) => {
    const p = String(req.path || "").toLowerCase();
    const blocked = new Set([
        "/server.js", "/server-upgraded.js", "/auth.js", "/db-setup.cjs",
        "/package.json", "/package-lock.json", "/package-upgraded.json",
        "/package-lock-upgraded.json", "/.gitignore"
    ]);
    if (
        blocked.has(p) ||
        /^\/(students|teachers)[^/]*\.json$/.test(p) ||
        /backup/i.test(p) ||
        p.startsWith("/uploads/") ||
        p.startsWith("/node_modules/") ||
        p.endsWith(".cjs") ||
        p.endsWith(".json") ||
        p.startsWith("/.git/") ||
        p.startsWith("/.env")
    ) {
        return res.sendStatus(404);
    }
    next();
});

app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true, limit: "1mb" }));
app.use(sessionMiddleware);
app.use("/api/auth", authRouter);

// Staff-only APIs. Individual student routes below also apply role checks.
app.use("/api/teachers", requireRole("admin"));

const PORT = process.env.PORT || 5000;


/* =====================================================
   DATABASE
===================================================== */

const studentLoginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 8,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: "Too many login attempts. Please try again later." }
});

const parentLoginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 8,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: "Too many login attempts. Please try again later." }
});

function parseSubjects(value) {
    if (Array.isArray(value)) return value;
    if (typeof value !== "string" || !value.trim()) return [];
    try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
        return [];
    }
}

function photoUrl(studentID, type) {
    return `/api/students/${encodeURIComponent(studentID)}/photo/${type}`;
}

function normalizeStudentRow(row) {
    if (!row) return null;
    const data = row.student_data && typeof row.student_data === "object"
        ? row.student_data : {};
    const id = row.student_id;
    const hasProfile = Boolean(row.has_profile_photo) || Boolean(data.photo);
    const hasCover = Boolean(row.has_cover_photo) || Boolean(data.coverPhoto);
    const safe = { ...data, id };
    delete safe.password;
    delete safe.passwordHash;
    delete safe.parentPassword;
    safe.photo = hasProfile ? photoUrl(id, "profile") : "";
    safe.coverPhoto = hasCover ? photoUrl(id, "cover") : "";
    return safe;
}

async function getStudentRow(studentID, client = pool) {
    const result = await client.query(
        `SELECT s.student_id, s.password_hash, s.student_data,
                s.created_at, s.updated_at,
                EXISTS (SELECT 1 FROM school_student_photos p
                        WHERE p.student_id = s.student_id AND p.photo_type = 'profile') AS has_profile_photo,
                EXISTS (SELECT 1 FROM school_student_photos p
                        WHERE p.student_id = s.student_id AND p.photo_type = 'cover') AS has_cover_photo
         FROM school_students s
         WHERE LOWER(s.student_id) = LOWER($1)
         LIMIT 1`,
        [String(studentID || "").trim()]
    );
    return result.rows[0] || null;
}

async function listStudentRows(client = pool) {
    const result = await client.query(
        `SELECT s.student_id, s.password_hash, s.student_data,
                s.created_at, s.updated_at,
                EXISTS (SELECT 1 FROM school_student_photos p
                        WHERE p.student_id = s.student_id AND p.photo_type = 'profile') AS has_profile_photo,
                EXISTS (SELECT 1 FROM school_student_photos p
                        WHERE p.student_id = s.student_id AND p.photo_type = 'cover') AS has_cover_photo
         FROM school_students s
         ORDER BY LOWER(COALESCE(s.student_data->>'name', s.student_id))`
    );
    return result.rows;
}

function safeParentStudent(row) {
    const student = normalizeStudentRow(row);
    if (!student) return null;
    return {
        id: student.id,
        name: student.name || "",
        className: student.className || "",
        subjects: student.subjects || [],
        attendance: student.attendance || "",
        attendanceRecords: student.attendanceRecords || {},
        performance: student.performance || "",
        status: student.status || "ACTIVE",
        feesBalance: student.feesBalance || "0",
        arrivalTime: student.arrivalTime || null,
        arrivalDate: student.arrivalDate || null,
        photo: student.photo || "",
        coverPhoto: student.coverPhoto || ""
    };
}

async function storeStudentPhoto(client, studentID, photoType, file) {
    if (!file) return;
    await client.query(
        `INSERT INTO school_student_photos
            (student_id, photo_type, content_type, photo_data, original_name, updated_at)
         VALUES ($1, $2, $3, $4, $5, NOW())
         ON CONFLICT (student_id, photo_type)
         DO UPDATE SET content_type = EXCLUDED.content_type,
                       photo_data = EXCLUDED.photo_data,
                       original_name = EXCLUDED.original_name,
                       updated_at = NOW()`,
        [studentID, photoType, file.mimetype, file.buffer, file.originalname]
    );
}

async function staffOrOwnStudent(req, res, next) {
    const target = String(req.params.studentID || "").trim().toLowerCase();
    const studentSession = req.session && req.session.student;
    const parentSession = req.session && req.session.parent;
    if (studentSession && String(studentSession.id || "").trim().toLowerCase() === target) {
        return next();
    }
    return requireRole("admin", "teacher")(req, res, next);
}

async function studentOrParentOrStaffPhotoAccess(req, res, next) {
    const target = String(req.params.studentID || "").trim().toLowerCase();
    const studentSession = req.session && req.session.student;
    const parentSession = req.session && req.session.parent;
    if (studentSession && String(studentSession.id || "").trim().toLowerCase() === target) {
        return next();
    }
    if (parentSession && String(parentSession.studentID || "").trim().toLowerCase() === target) {
        return next();
    }
    return requireRole("admin", "teacher")(req, res, next);
}

async function updateStudentData(studentID, changes, client = pool) {
    const result = await client.query(
        `UPDATE school_students
         SET student_data = student_data || $2::jsonb,
             updated_at = NOW()
         WHERE LOWER(student_id) = LOWER($1)
         RETURNING student_id`,
        [studentID, JSON.stringify(changes)]
    );
    return result.rowCount > 0;
}

/* =====================================================
   SERVER STATUS
===================================================== */
app.get("/api/status", async (req, res) => {
    try {
        await pool.query("SELECT 1");
        return res.json({ success: true, message: "LearnerGrid server and database are online." });
    } catch (error) {
        console.error("Status database check failed:", error.code || "unknown");
        return res.status(503).json({ success: false, message: "Database is temporarily unavailable." });
    }
});

/* =====================================================
   REGISTER STUDENT (STAFF ONLY)
===================================================== */
app.post(
    "/api/students",
    requireRole("admin", "teacher"),
    upload.fields([{ name: "photo", maxCount: 1 }, { name: "coverPhoto", maxCount: 1 }]),
    async (req, res) => {
        const client = await pool.connect();
        try {
            const body = req.body || {};
            const name = String(body.name || "").trim();
            const id = String(body.id || "").trim();
            const className = String(body.className || "").trim();
            const password = String(body.password || "");
            const parentPassword = String(body.parentPassword || "");

            if (!name || !id || !className || password.length < 8 || password.length > 200) {
                return res.status(400).json({
                    success: false,
                    message: "Student name, ID, class and a password of at least 8 characters are required."
                });
            }
            if (parentPassword && (parentPassword.length < 8 || parentPassword.length > 200)) {
                return res.status(400).json({ success: false, message: "Parent portal password must be at least 8 characters." });
            }

            const studentData = {
                id,
                name,
                className,
                subjects: parseSubjects(body.subjects),
                parentName: String(body.parentName || "").trim(),
                parentPhone: String(body.parentPhone || "").trim(),
                medicalInfo: String(body.medicalInfo || "").trim(),
                attendance: String(body.attendance || "").trim(),
                performance: String(body.performance || "").trim(),
                status: String(body.status || "ACTIVE").trim(),
                feesBalance: String(body.feesBalance || "0"),
                arrivalTime: null,
                arrivalDate: null,
                lastScan: null,
                departureTime: null,
                attendanceRecords: {},
                createdAt: new Date().toISOString()
            };
            const passwordHash = await bcrypt.hash(password, 12);
            const files = req.files || {};

            await client.query("BEGIN");
            await client.query(
                `INSERT INTO school_students (student_id, password_hash, student_data)
                 VALUES ($1, $2, $3::jsonb)`,
                [id, passwordHash, JSON.stringify(studentData)]
            );
            await storeStudentPhoto(client, id, "profile", files.photo && files.photo[0]);
            await storeStudentPhoto(client, id, "cover", files.coverPhoto && files.coverPhoto[0]);

            if (parentPassword) {
                const parentHash = await bcrypt.hash(parentPassword, 12);
                await client.query(
                    `INSERT INTO school_parent_accounts (student_id, parent_name, password_hash, active)
                     VALUES ($1, $2, $3, TRUE)
                     ON CONFLICT (student_id) DO UPDATE
                     SET parent_name = EXCLUDED.parent_name,
                         password_hash = EXCLUDED.password_hash,
                         active = TRUE,
                         updated_at = NOW()`,
                    [id, studentData.parentName, parentHash]
                );
            }
            await client.query("COMMIT");
            const saved = await getStudentRow(id);
            return res.status(201).json({ success: true, message: "Student saved successfully.", student: normalizeStudentRow(saved), parentAccessConfigured: Boolean(parentPassword) });
        } catch (error) {
            await client.query("ROLLBACK").catch(() => {});
            if (error.code === "23505") {
                return res.status(409).json({ success: false, message: "A student with this ID already exists." });
            }
            console.error("Student registration failed:", error.code || error.name);
            return res.status(500).json({ success: false, message: "Unable to save student." });
        } finally {
            client.release();
        }
    }
);

/* =====================================================
   GET ALL STUDENTS (STAFF ONLY)
===================================================== */
app.get("/api/students", requireRole("admin", "teacher"), async (req, res) => {
    try {
        const rows = await listStudentRows();
        return res.json({ success: true, students: rows.map(normalizeStudentRow) });
    } catch (error) {
        console.error("Student list failed:", error.code || error.name);
        return res.status(500).json({ success: false, message: "Unable to load students." });
    }
});

/* =====================================================
   SECURE STUDENT PHOTO (PROFILE OR COVER)
===================================================== */
app.get("/api/students/:studentID/photo/:photoType", studentOrParentOrStaffPhotoAccess, async (req, res) => {
    try {
        const studentID = String(req.params.studentID || "").trim();
        const photoType = String(req.params.photoType || "").toLowerCase();
        if (!["profile", "cover"].includes(photoType)) return res.sendStatus(404);
        const result = await pool.query(
            `SELECT content_type, photo_data
             FROM school_student_photos
             WHERE LOWER(student_id) = LOWER($1) AND photo_type = $2`,
            [studentID, photoType]
        );
        if (!result.rows[0]) return res.sendStatus(404);
        res.setHeader("Content-Type", result.rows[0].content_type || "image/jpeg");
        res.setHeader("Cache-Control", "private, no-store");
        res.setHeader("X-Content-Type-Options", "nosniff");
        return res.send(result.rows[0].photo_data);
    } catch (error) {
        console.error("Student photo retrieval failed:", error.code || error.name);
        return res.sendStatus(500);
    }
});

/* =====================================================
   GET ONE STUDENT (STAFF OR OWN STUDENT/PARENT)
===================================================== */
app.get("/api/students/:studentID", staffOrOwnStudent, async (req, res) => {
    try {
        const row = await getStudentRow(req.params.studentID);
        if (!row) return res.status(404).json({ success: false, message: "Student not found." });
        return res.json({ success: true, student: normalizeStudentRow(row) });
    } catch (error) {
        console.error("Get student failed:", error.code || error.name);
        return res.status(500).json({ success: false, message: "Unable to load student." });
    }
});

/* =====================================================
   EDIT STUDENT (STAFF ONLY)
===================================================== */
app.put(
    "/api/students/:studentID",
    requireRole("admin", "teacher"),
    upload.fields([{ name: "photo", maxCount: 1 }, { name: "coverPhoto", maxCount: 1 }]),
    async (req, res) => {
        const client = await pool.connect();
        try {
            const studentID = String(req.params.studentID || "").trim();
            const body = req.body || {};
            const row = await getStudentRow(studentID, client);
            if (!row) return res.status(404).json({ success: false, message: "Student not found." });

            const changes = {};
            const allowed = ["name", "className", "parentName", "parentPhone", "medicalInfo", "attendance", "performance", "status", "feesBalance"];
            for (const key of allowed) {
                if (body[key] !== undefined) changes[key] = String(body[key]);
            }
            if (body.subjects !== undefined) changes.subjects = parseSubjects(body.subjects);
            if (body.id !== undefined && String(body.id).trim().toLowerCase() !== row.student_id.toLowerCase()) {
                return res.status(400).json({ success: false, message: "Student ID cannot be changed." });
            }
            const newPassword = String(body.password || "");
            if (newPassword && newPassword.length < 8) {
                return res.status(400).json({ success: false, message: "Student password must be at least 8 characters." });
            }
            const parentPassword = String(body.parentPassword || "");
            if (parentPassword && parentPassword.length < 8) {
                return res.status(400).json({ success: false, message: "Parent portal password must be at least 8 characters." });
            }

            await client.query("BEGIN");
            const passwordHash = newPassword ? await bcrypt.hash(newPassword, 12) : row.password_hash;
            const updatedData = { ...(row.student_data || {}), ...changes, id: row.student_id };
            await client.query(
                `UPDATE school_students
                 SET student_data = $2::jsonb, password_hash = $3, updated_at = NOW()
                 WHERE student_id = $1`,
                [row.student_id, JSON.stringify(updatedData), passwordHash]
            );
            const files = req.files || {};
            await storeStudentPhoto(client, row.student_id, "profile", files.photo && files.photo[0]);
            await storeStudentPhoto(client, row.student_id, "cover", files.coverPhoto && files.coverPhoto[0]);
            if (parentPassword) {
                const parentHash = await bcrypt.hash(parentPassword, 12);
                await client.query(
                    `INSERT INTO school_parent_accounts (student_id, parent_name, password_hash, active)
                     VALUES ($1, $2, $3, TRUE)
                     ON CONFLICT (student_id) DO UPDATE
                     SET parent_name = EXCLUDED.parent_name,
                         password_hash = EXCLUDED.password_hash,
                         active = TRUE,
                         updated_at = NOW()`,
                    [row.student_id, updatedData.parentName || "", parentHash]
                );
            }
            await client.query("COMMIT");
            const saved = await getStudentRow(row.student_id);
            return res.json({ success: true, message: "Student updated successfully.", student: normalizeStudentRow(saved), parentAccessConfigured: Boolean(parentPassword) });
        } catch (error) {
            await client.query("ROLLBACK").catch(() => {});
            console.error("Student update failed:", error.code || error.name);
            return res.status(500).json({ success: false, message: "Unable to update student." });
        } finally {
            client.release();
        }
    }
);

/* =====================================================
   QR SCAN / ARRIVAL ATTENDANCE
===================================================== */
app.post("/api/scan/:studentID", async (req, res, next) => {
    const target = String(req.params.studentID || "").trim().toLowerCase();
    const studentSession = req.session && req.session.student;
    if (studentSession && String(studentSession.id || "").trim().toLowerCase() === target) return next();
    return requireRole("admin", "teacher")(req, res, next);
}, async (req, res) => {
    try {
        const row = await getStudentRow(req.params.studentID);
        if (!row) return res.status(404).json({ success: false, message: "Student not found." });
        const student = normalizeStudentRow(row);
        const now = new Date();
        const arrivalTime = now.toLocaleTimeString("en-UG", { timeZone: "Africa/Kampala", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: true });
        const arrivalDate = now.toLocaleDateString("en-UG", { timeZone: "Africa/Kampala" });
        const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Kampala", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
        const attendanceRecords = { ...(student.attendanceRecords || {}), [today]: "Present" };
        const changes = { arrivalTime, arrivalDate, lastScan: now.toISOString(), attendanceRecords };
        await updateStudentData(row.student_id, changes);
        return res.json({
            success: true,
            message: "QR scan recorded successfully.",
            scan: { studentID: row.student_id, arrivalTime, arrivalDate, timestamp: changes.lastScan },
            student: {
                id: row.student_id,
                name: student.name || "",
                className: student.className || "",
                attendance: student.attendance || "",
                performance: student.performance || "",
                status: student.status || "ACTIVE",
                arrivalTime,
                arrivalDate
            }
        });
    } catch (error) {
        console.error("QR scan failed:", error.code || error.name);
        return res.status(500).json({ success: false, message: "Unable to record QR scan." });
    }
});

/* =====================================================
   DAILY ATTENDANCE (STAFF ONLY)
===================================================== */
app.post("/api/attendance", requireRole("admin", "teacher"), async (req, res) => {
    try {
        const { studentID, status, date } = req.body || {};
        if (!studentID || typeof status !== "string" || !status.trim()) {
            return res.status(400).json({ success: false, message: "Student ID and attendance status are required." });
        }
        const row = await getStudentRow(studentID);
        if (!row) return res.status(404).json({ success: false, message: "Student not found." });
        const attendanceDate = date || new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Kampala", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
        const data = row.student_data || {};
        const attendanceRecords = { ...(data.attendanceRecords || {}), [attendanceDate]: status.trim() };
        await updateStudentData(row.student_id, { attendanceRecords });
        return res.json({ success: true, message: "Daily attendance saved successfully.", studentID: row.student_id, date: attendanceDate, status: status.trim() });
    } catch (error) {
        console.error("Attendance save failed:", error.code || error.name);
        return res.status(500).json({ success: false, message: "Unable to save attendance." });
    }
});

/* =====================================================
   STUDENT PASSWORD LOGIN
===================================================== */
app.post("/api/student-login", studentLoginLimiter, async (req, res) => {
    try {
        const { studentID, password } = req.body || {};
        if (typeof studentID !== "string" || typeof password !== "string" || !studentID.trim() || !password || password.length > 200) {
            return res.status(400).json({ success: false, message: "Student ID and password are required." });
        }
        const row = await getStudentRow(studentID);
        if (!row || !(await bcrypt.compare(password, row.password_hash))) {
            return res.status(401).json({ success: false, message: "Incorrect Student ID or password." });
        }
        await new Promise((resolve, reject) => req.session.regenerate(error => error ? reject(error) : resolve()));
        req.session.student = { id: row.student_id, role: "student" };
        await new Promise((resolve, reject) => req.session.save(error => error ? reject(error) : resolve()));
        const fresh = await getStudentRow(row.student_id);
        return res.json({ success: true, message: "Student login successful.", student: normalizeStudentRow(fresh) });
    } catch (error) {
        console.error("Student login failed:", error.code || error.name);
        return res.status(500).json({ success: false, message: "Unable to complete student login." });
    }
});

/* =====================================================
   PARENT LOGIN / SESSION
===================================================== */
app.post("/api/parent-login", parentLoginLimiter, async (req, res) => {
    try {
        const { studentID, password } = req.body || {};
        if (typeof studentID !== "string" || typeof password !== "string" || !studentID.trim() || !password || password.length > 200) {
            return res.status(400).json({ success: false, message: "Student ID and parent portal password are required." });
        }
        const result = await pool.query(
            `SELECT p.student_id, p.password_hash, p.active
             FROM school_parent_accounts p
             WHERE LOWER(p.student_id) = LOWER($1)
             LIMIT 1`,
            [studentID.trim()]
        );
        const account = result.rows[0];
        if (!account || !account.active || !(await bcrypt.compare(password, account.password_hash))) {
            return res.status(401).json({ success: false, message: "Parent access could not be verified. Check the Student ID and parent password or contact the school." });
        }
        const row = await getStudentRow(account.student_id);
        if (!row) return res.status(404).json({ success: false, message: "Student record is unavailable." });
        await new Promise((resolve, reject) => req.session.regenerate(error => error ? reject(error) : resolve()));
        req.session.parent = { studentID: row.student_id, role: "parent" };
        await new Promise((resolve, reject) => req.session.save(error => error ? reject(error) : resolve()));
        return res.json({ success: true, message: "Parent login successful.", student: safeParentStudent(await getStudentRow(row.student_id)) });
    } catch (error) {
        console.error("Parent login failed:", error.code || error.name);
        return res.status(500).json({ success: false, message: "Unable to complete parent login." });
    }
});

app.get("/api/parent/me", async (req, res) => {
    try {
        const parent = req.session && req.session.parent;
        if (!parent || !parent.studentID) return res.status(401).json({ success: false, message: "Parent login required." });
        const row = await getStudentRow(parent.studentID);
        if (!row) return res.status(404).json({ success: false, message: "Student record is unavailable." });
        return res.json({ success: true, student: safeParentStudent(row) });
    } catch (error) {
        console.error("Parent session lookup failed:", error.code || error.name);
        return res.status(500).json({ success: false, message: "Unable to load parent information." });
    }
});

/* =====================================================
   CHANGE STUDENT PASSWORD
===================================================== */
app.post("/api/change-password", async (req, res) => {
    try {
        const loggedInStudent = req.session && req.session.student;
        if (!loggedInStudent || !loggedInStudent.id) return res.status(401).json({ success: false, message: "Student login required." });
        const { studentId, currentPassword, newPassword } = req.body || {};
        if (String(studentId || "").trim().toLowerCase() !== String(loggedInStudent.id).trim().toLowerCase()) {
            return res.status(403).json({ success: false, message: "You can only change your own password." });
        }
        if (typeof currentPassword !== "string" || typeof newPassword !== "string" || newPassword.length < 8 || newPassword.length > 200) {
            return res.status(400).json({ success: false, message: "New password must be at least 8 characters." });
        }
        const row = await getStudentRow(loggedInStudent.id);
        if (!row) return res.status(404).json({ success: false, message: "Student not found." });
        if (!(await bcrypt.compare(currentPassword, row.password_hash))) {
            return res.status(401).json({ success: false, message: "Current password is incorrect." });
        }
        const newHash = await bcrypt.hash(newPassword, 12);
        await pool.query("UPDATE school_students SET password_hash = $2, updated_at = NOW() WHERE student_id = $1", [row.student_id, newHash]);
        return res.json({ success: true, message: "Password changed successfully." });
    } catch (error) {
        console.error("Password change failed:", error.code || error.name);
        return res.status(500).json({ success: false, message: "Unable to change password." });
    }
});

/* =====================================================
   STUDENT LOCATION (PERSISTENT IN NEON)
===================================================== */
app.post("/api/location", async (req, res) => {
    try {
        const { studentID, latitude, longitude } = req.body || {};
        const loggedInStudent = req.session && req.session.student;
        if (!loggedInStudent || String(loggedInStudent.id).toLowerCase() !== String(studentID || "").trim().toLowerCase()) {
            return res.status(403).json({ success: false, message: "Student login required to share your own location." });
        }
        if (typeof latitude !== "number" || typeof longitude !== "number" || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
            return res.status(400).json({ success: false, message: "Invalid location data." });
        }
        const exists = await getStudentRow(studentID);
        if (!exists) return res.status(404).json({ success: false, message: "Student not found." });
        await pool.query(
            `INSERT INTO school_student_locations (student_id, latitude, longitude, updated_at)
             VALUES ($1, $2, $3, NOW())
             ON CONFLICT (student_id) DO UPDATE
             SET latitude = EXCLUDED.latitude, longitude = EXCLUDED.longitude, updated_at = NOW()`,
            [exists.student_id, latitude, longitude]
        );
        return res.json({ success: true, message: "Location received." });
    } catch (error) {
        console.error("Student location save failed:", error.code || error.name);
        return res.status(500).json({ success: false, message: "Unable to save location." });
    }
});

app.delete("/api/location", async (req, res) => {
    try {
        const loggedInStudent = req.session && req.session.student;
        if (!loggedInStudent || !loggedInStudent.id) return res.status(401).json({ success: false, message: "Student login required." });
        await pool.query("DELETE FROM school_student_locations WHERE student_id = $1", [loggedInStudent.id]);
        return res.json({ success: true, message: "Location sharing stopped successfully." });
    } catch (error) {
        console.error("Stop location failed:", error.code || error.name);
        return res.status(500).json({ success: false, message: "Unable to stop location sharing." });
    }
});

app.get("/api/location/:studentID", requireRole("admin", "teacher"), async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT latitude, longitude, updated_at
             FROM school_student_locations WHERE LOWER(student_id) = LOWER($1)`,
            [req.params.studentID]
        );
        if (!result.rows[0]) return res.status(404).json({ success: false, message: "No location available." });
        return res.json({ success: true, studentID: req.params.studentID, location: {
            latitude: Number(result.rows[0].latitude),
            longitude: Number(result.rows[0].longitude),
            updatedAt: result.rows[0].updated_at
        }});
    } catch (error) {
        console.error("Get location failed:", error.code || error.name);
        return res.status(500).json({ success: false, message: "Unable to load location." });
    }
});

/* =====================================================
   DELETE STUDENT (ADMIN ONLY)
===================================================== */
app.delete("/api/students/:studentID", requireRole("admin"), async (req, res) => {
    try {
        const result = await pool.query(
            "DELETE FROM school_students WHERE LOWER(student_id) = LOWER($1) RETURNING student_id",
            [String(req.params.studentID || "").trim()]
        );
        if (!result.rowCount) return res.status(404).json({ success: false, message: "Student not found." });
        return res.json({ success: true, message: "Student deleted successfully." });
    } catch (error) {
        console.error("Student deletion failed:", error.code || error.name);
        return res.status(500).json({ success: false, message: "Unable to delete student." });
    }
});

/* =====================================================
   TEACHER REGISTRATION
===================================================== */



app.post(
    "/api/teachers",
    (req, res, next) => {
        teacherPhotoUpload.single("photo")(req, res, error => {
            if (error) {
                return res.status(400).json({
                    success: false,
                    message: error.message
                });
            }
            next();
        });
    },
    async (req, res) => {
        let username;
        let accountCreated = false;

        const removePhoto = () => {
            if (req.file && fs.existsSync(req.file.path)) {
                try {
                    fs.unlinkSync(req.file.path);
                } catch (_) {}
            }
        };

        try {
            const {
                name, id, password, phone, subjects, classes
            } = req.body || {};

            if (
                typeof name !== "string" ||
                typeof id !== "string" ||
                typeof password !== "string" ||
                !name.trim() ||
                !id.trim() ||
                password.length < 12 ||
                password.length > 200
            ) {
                removePhoto();
                return res.status(400).json({
                    success: false,
                    message: "Enter valid details and a password of at least 12 characters."
                });
            }

            if (!req.file) {
                return res.status(400).json({
                    success: false,
                    message: "Teacher photograph is required."
                });
            }

            const teacherID = id.trim();
            username = teacherID.toLowerCase();

            const existingTeacher = await pool.query(
                "SELECT id FROM school_users WHERE LOWER(username) = $1 LIMIT 1",
                [username]
            );
            if (existingTeacher.rowCount) {
                removePhoto();
                return res.status(409).json({ success: false, message: "Teacher ID already exists." });
            }

            const passwordHash = await bcrypt.hash(password, 12);

            const teacher = {
                name: name.trim(),
                id: teacherID,
                phone: String(phone || "").trim(),
               subjects: parseTeacherList(subjects),
               classes: parseTeacherList(classes),
                photo: req.file.filename,
                createdAt: new Date().toISOString()
            };

            await pool.query(
                `INSERT INTO school_users
                 (username, full_name, password_hash, role, profile_data)
                 VALUES ($1, $2, $3, 'teacher', $4::jsonb)`,
                [
                    username,
                    teacher.name,
                    passwordHash,
                    JSON.stringify({
                        phone: teacher.phone,
                        subjects: teacher.subjects,
                        classes: teacher.classes,
                        photo: teacher.photo
                    })
                ]
            );

            accountCreated = true;

            return res.status(201).json({
                success: true,
                message: "Teacher registered successfully.",
                teacher: {
                    name: teacher.name,
                    id: teacher.id,
                    phone: teacher.phone,
                    subjects: teacher.subjects,
                    classes: teacher.classes,
                    photo: teacher.photo,
                    createdAt: teacher.createdAt
                }
            });

        } catch (error) {
            if (accountCreated && username) {
                await pool.query(
                    "DELETE FROM school_users WHERE username = $1 AND role = 'teacher'",
                    [username]
                ).catch(() => {});
            }

            removePhoto();

            console.error("Teacher registration failed:", error.code || "unknown");

            return res.status(500).json({
                success: false,
                message: "Unable to register teacher."
            });
        }
    }
);
// SECURE TEACHER PROFILE PHOTO
app.get("/api/teacher-profile/:teacherID/photo", async (req, res) => {
    try {
        const requester = req.session && req.session.user;

        if (!requester || !requester.id) {
            return res.sendStatus(401);
        }

        const staffResult = await pool.query(
            "SELECT id, role, active FROM school_users WHERE id = $1",
            [requester.id]
        );

        const staff = staffResult.rows[0];

        if (!staff || !staff.active) {
            return res.sendStatus(401);
        }

        const result = await pool.query(
            `SELECT id, profile_data
             FROM school_users
             WHERE LOWER(username) = LOWER($1)
             AND role = 'teacher'`,
            [req.params.teacherID]
        );

        const teacher = result.rows[0];

        if (!teacher) {
            return res.sendStatus(404);
        }

        if (staff.role !== "admin" && String(staff.id) !== String(teacher.id)) {
            return res.sendStatus(403);
        }

        const profile = teacher.profile_data || {};

        const filename = profile.photo;

        if (
            typeof filename !== "string" ||
            path.basename(filename) !== filename ||
            !/^teacher-\d+-\d+\.(jpg|png|webp)$/i.test(filename)
        ) {
            return res.sendStatus(404);
        }

        const photoPath = path.join(uploadDir, filename);

        if (!fs.existsSync(photoPath)) {
            return res.sendStatus(404);
        }

        res.setHeader("Cache-Control", "private, no-store");
        res.setHeader("X-Content-Type-Options", "nosniff");

        return res.sendFile(photoPath);

    } catch (error) {
        console.error(
            "Teacher photo retrieval failed:",
            error.code || "unknown"
        );

        return res.sendStatus(500);
    }
});

// Limit public teacher registration attempts
const teacherSelfRegistrationLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    standardHeaders: true,
    legacyHeaders: false
});

// Convert comma-separated form values into arrays
function parseTeacherList(value) {
    if (Array.isArray(value)) return value;

    if (typeof value !== "string") return [];

    try {
        const parsed = JSON.parse(value);
        if (Array.isArray(parsed)) return parsed;
    } catch (_) {}

    return value.split(",")
        .map(item => item.trim())
        .filter(Boolean);
}


// OPTION 1: ADMIN GENERATES INVITATION CODE
app.post("/api/teacher-invitations", requireRole("admin"), async (req, res) => {
    try {
        const invitationCode = crypto.randomBytes(9)
            .toString("hex")
            .toUpperCase();

        const tokenHash = crypto.createHash("sha256")
            .update(invitationCode)
            .digest("hex");

        const result = await pool.query(
            `INSERT INTO teacher_invitations
             (token_hash, created_by, expires_at)
             VALUES ($1, $2, NOW() + INTERVAL '7 days')
             RETURNING expires_at`,
            [tokenHash, req.session.user.id]
        );

        return res.status(201).json({
            success: true,
            message: "Teacher invitation created.",
            invitationCode,
            expiresAt: result.rows[0].expires_at
        });

    } catch (error) {
        console.error("Invitation creation failed:", error.code || "unknown");

        return res.status(500).json({
            success: false,
            message: "Unable to create teacher invitation."
        });
    }
});


// OPTION 2: TEACHER SELF-REGISTRATION
app.post(
    "/api/teacher-registration",
    teacherSelfRegistrationLimiter,
    (req, res, next) => {
        teacherPhotoUpload.single("photo")(req, res, error => {
            if (error) {
                return res.status(400).json({
                    success: false,
                    message: error.message
                });
            }
            next();
        });
    },
    async (req, res) => {

        const client = await pool.connect();

        let transactionStarted = false;

        const removePhoto = () => {
            if (req.file && fs.existsSync(req.file.path)) {
                try {
                    fs.unlinkSync(req.file.path);
                } catch (_) {}
            }
        };

        try {
            const {
                invitationCode,
                name,
                id,
                password,
                phone,
                subjects,
                classes
            } = req.body || {};

            if (
                typeof invitationCode !== "string" ||
                typeof name !== "string" ||
                typeof id !== "string" ||
                typeof password !== "string" ||
                !invitationCode.trim() ||
                !name.trim() ||
                !id.trim() ||
                password.length < 12 ||
                password.length > 200 ||
                !req.file
            ) {
                removePhoto();

                return res.status(400).json({
                    success: false,
                    message: "Enter a valid invitation, teacher details, password and photograph."
                });
            }

            const username = id.trim().toLowerCase();

            const tokenHash = crypto.createHash("sha256")
                .update(invitationCode.trim().toUpperCase())
                .digest("hex");

            await client.query("BEGIN");
            transactionStarted = true;

            // Lock invitation so it cannot be reused
            const invitation = await client.query(
                `SELECT id FROM teacher_invitations
                 WHERE token_hash = $1
                 AND used_at IS NULL
                 AND expires_at > NOW()
                 FOR UPDATE`,
                [tokenHash]
            );

            if (!invitation.rowCount) {
                await client.query("ROLLBACK");
                transactionStarted = false;
                removePhoto();

                return res.status(400).json({
                    success: false,
                    message: "Invitation code is invalid, expired or already used."
                });
            }

            const existing = await client.query(
                "SELECT id FROM school_users WHERE LOWER(username) = $1",
                [username]
            );

            if (existing.rowCount) {
                await client.query("ROLLBACK");
                transactionStarted = false;
                removePhoto();

                return res.status(409).json({
                    success: false,
                    message: "This teacher ID already exists."
                });
            }

            const passwordHash = await bcrypt.hash(password, 12);

            const teacher = {
                name: name.trim(),
                id: id.trim(),
                phone: String(phone || "").trim(),
                subjects: parseTeacherList(subjects),
                classes: parseTeacherList(classes),
                photo: req.file.filename,
                createdAt: new Date().toISOString()
            };

            await client.query(
                `INSERT INTO school_users
                 (username, full_name, password_hash, role, profile_data)
                 VALUES ($1, $2, $3, 'teacher', $4::jsonb)`,
                [
                    username,
                    teacher.name,
                    passwordHash,
                    JSON.stringify({
                        phone: teacher.phone,
                        subjects: teacher.subjects,
                        classes: teacher.classes,
                        photo: teacher.photo
                    })
                ]
            );

            await client.query(
                `UPDATE teacher_invitations
                 SET used_at = NOW()
                 WHERE id = $1 AND used_at IS NULL`,
                [invitation.rows[0].id]
            );

            await client.query("COMMIT");
            transactionStarted = false;

            return res.status(201).json({
                success: true,
                message: "Teacher registration successful.",
                teacher: {
                    name: teacher.name,
                    id: teacher.id,
                    phone: teacher.phone,
                    subjects: teacher.subjects,
                    classes: teacher.classes
                }
            });

        } catch (error) {

            if (transactionStarted) {
                await client.query("ROLLBACK").catch(() => {});
            }

            removePhoto();

            console.error(
                "Teacher self-registration failed:",
                error.code || "unknown"
            );

            return res.status(500).json({
                success: false,
                message: "Unable to complete teacher registration."
            });

        } finally {
            client.release();
        }
    }
);

/* =====================================================
   GET ALL TEACHERS
===================================================== */

app.get("/api/teachers", async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT username, full_name, profile_data, created_at
             FROM school_users WHERE role = 'teacher'
             ORDER BY LOWER(full_name)`
        );
        const safeTeachers = result.rows.map(row => {
            const profile = row.profile_data || {};
            return {
                name: row.full_name,
                id: row.username,
                phone: profile.phone || "",
                photo: profile.photo || "",
                subjects: profile.subjects || [],
                classes: profile.classes || [],
                createdAt: row.created_at
            };
        });
        return res.json({ success: true, teachers: safeTeachers });
    } catch (error) {
        console.error("Teacher list failed:", error.code || error.name);
        return res.status(500).json({ success: false, message: "Unable to load teachers." });
    }
});

/* =====================================================
   UNKNOWN API ROUTE
===================================================== */

app.use("/api", (req, res) => {
    return res.status(404).json({ success: false, message: "API endpoint not found." });
});

// Serve only application pages and public front-end assets. Private data and
// server configuration files are blocked by the guard near the top of this file.
app.use(express.static(__dirname, {
    dotfiles: "deny",
    index: "index.html",
    fallthrough: true,
    setHeaders(res, filePath) {
        if (/\.(html|js|css)$/i.test(filePath)) {
            res.setHeader("Cache-Control", "no-cache");
        }
    }
}));

/* =====================================================
   START SERVER
===================================================== */

app.listen(
    PORT,
    "0.0.0.0",
    () => {

        console.log(
            `School Tracking Server running on port ${PORT}`
        );

    }
);
