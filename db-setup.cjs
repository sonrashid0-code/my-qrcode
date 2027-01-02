"use strict";

require("dotenv").config();
const { Pool } = require("pg");

if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL is missing.");
    process.exit(1);
}

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 2
});

async function setupDatabase() {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS school_users (
            id BIGSERIAL PRIMARY KEY,
            username TEXT NOT NULL UNIQUE,
            full_name TEXT NOT NULL,
            password_hash TEXT NOT NULL,
            role TEXT NOT NULL CHECK (role IN ('admin', 'teacher')),
            active BOOLEAN NOT NULL DEFAULT TRUE,
            profile_data JSONB NOT NULL DEFAULT '{}'::jsonb,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS school_students (
            student_id TEXT PRIMARY KEY,
            password_hash TEXT NOT NULL,
            student_data JSONB NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE UNIQUE INDEX IF NOT EXISTS school_students_student_id_lower_uidx
            ON school_students (LOWER(student_id));

        CREATE TABLE IF NOT EXISTS school_student_photos (
            student_id TEXT NOT NULL REFERENCES school_students(student_id) ON DELETE CASCADE,
            photo_type TEXT NOT NULL CHECK (photo_type IN ('profile', 'cover')),
            content_type TEXT NOT NULL,
            photo_data BYTEA NOT NULL,
            original_name TEXT NOT NULL DEFAULT '',
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (student_id, photo_type)
        );

        CREATE TABLE IF NOT EXISTS school_parent_accounts (
            student_id TEXT PRIMARY KEY REFERENCES school_students(student_id) ON DELETE CASCADE,
            parent_name TEXT NOT NULL DEFAULT '',
            password_hash TEXT NOT NULL,
            active BOOLEAN NOT NULL DEFAULT TRUE,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS school_student_locations (
            student_id TEXT PRIMARY KEY REFERENCES school_students(student_id) ON DELETE CASCADE,
            latitude DOUBLE PRECISION NOT NULL,
            longitude DOUBLE PRECISION NOT NULL,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS teacher_invitations (
            id BIGSERIAL PRIMARY KEY,
            token_hash TEXT NOT NULL UNIQUE,
            created_by BIGINT NOT NULL REFERENCES school_users(id),
            expires_at TIMESTAMPTZ NOT NULL,
            used_at TIMESTAMPTZ,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS school_audit_log (
            id BIGSERIAL PRIMARY KEY,
            actor_user_id BIGINT REFERENCES school_users(id),
            action TEXT NOT NULL,
            entity_type TEXT NOT NULL,
            entity_id TEXT,
            details JSONB NOT NULL DEFAULT '{}'::jsonb,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
    `);

    const result = await pool.query(`
        SELECT table_name
        FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_name = ANY($1::text[])
        ORDER BY table_name
    `, [[
        "school_users",
        "school_students",
        "school_student_photos",
        "school_parent_accounts",
        "school_student_locations",
        "teacher_invitations",
        "school_audit_log"
    ]]);

    console.log("LearnerGrid database tables ready:");
    result.rows.forEach(row => console.log("- " + row.table_name));
}

setupDatabase()
    .catch(error => {
        console.error("Database setup failed:", error.code || error.name);
        process.exitCode = 1;
    })
    .finally(async () => {
        await pool.end();
    });
