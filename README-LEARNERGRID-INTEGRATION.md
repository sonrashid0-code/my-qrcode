# LearnerGrid integration candidate

This package connects the student records API to Neon PostgreSQL, adds student and parent sessions, stores student profile/cover photos in Neon, protects staff pages, and points generated QR codes at the actual Render service origin.

## Important deployment status

This is a reviewed integration candidate, not a claim that the live Render site has already been updated or tested. Do not push it to production until the local database setup, photo migration, staff login, student login, parent access, and QR scan have been tested.

The Render dashboard information supplied during this conversation showed the service URL as:

`https://my-qrcode-1.onrender.com`

The QR generator uses the live page origin when deployed, and `https://my-qrcode-1.onrender.com` when generating from `localhost`. Verify the Render service URL in the dashboard before deployment; update the fallback if the service URL changes.

## Database tables

Run `npm run db:setup` using the same private `DATABASE_URL` that contains the existing `school_students` (three migrated students) and `school_users` (one admin and one teacher) rows. The setup script creates the additional parent-account, photo, location, and teacher-invitation tables. It does not delete existing rows.

The student API now reads and writes `school_students`, not `students.json`. Student and parent passwords are stored as bcrypt hashes. Parent access requires a separate parent portal password set by an authorized staff member.

## Local setup order

1. Back up the existing project folder and keep both Git stashes.
2. Copy the package files and application files from this package into the project folder. Do not overwrite `.env`, `students.json`, `teachers.json`, `uploads/`, or your local backups.
3. Ensure your private local `.env` contains `DATABASE_URL` and `SESSION_SECRET` for the same Neon database where the three students were migrated.
4. Run `npm install`.
5. Run `npm run db:setup`.
6. Run `npm run photos:migrate`. This reads only `students.json` and the local `uploads/` folder, then copies referenced profile images into `school_student_photos`. It does not delete the originals.
7. Run `npm start` and open `http://localhost:5000/staff-login.html`.
8. Sign in with an existing staff account. Test student list, student login, attendance update, record edit, and parent login using fictional/test credentials first.
9. For each of the three existing students, use the staff edit form to set a separate parent portal password. Existing student passwords remain separate.
10. Only after all local tests pass, stage the reviewed files explicitly and deploy.

## Render environment

The Render service must have `DATABASE_URL` and `SESSION_SECRET` set to the same Neon database and a strong unique session secret. Also set `NODE_ENV=production` so session cookies use the `Secure` flag. The Render dashboard screenshot supplied during this conversation showed `DATABASE_URL` and `SESSION_SECRET` being added; verify `NODE_ENV=production` is also present before deploying. Do not share or commit any secret values.

The deployed service is expected to install dependencies from `package.json`/`package-lock.json` and start with `npm start`.

## Access model in this candidate

- Staff pages (teacher dashboard, QR generator, tracking) require an admin or teacher session.
- Student login uses the student ID and the password hash stored in Neon.
- A student's own profile/photo route requires that student's session.
- Parent login uses the student ID and a separate parent portal password set by school staff. Parents see only the reduced child summary returned by `/api/parent/me`.
- Attendance and record updates require staff authorization, except a logged-in student can record their own QR arrival.
- Student photos are stored as database blobs in Neon, not on Render's temporary filesystem.

## Known items still requiring verification or follow-up

- Existing student photo files must be copied from the local `uploads/` directory by running `npm run photos:migrate`. The ZIP did not include private uploads or `students.json`.
- Parent accounts for existing students do not exist until a staff member sets each parent portal password in the edit form.
- Teacher profile photos are still stored in the private local `uploads/` folder in this candidate; move those to persistent storage before relying on them in production.
- The old local JSON files and backups contain private information and possibly old plaintext passwords. Keep them private; do not add them to GitHub. Once the new login system is verified, plan a secure cleanup of old plaintext copies.
- The completed Nexora report application source was not included in the uploaded LearnerGrid ZIP. Report integration remains a separate next step; preserve the Nexora project until the report module has been copied and tested.
- Multi-phone QR scanning still needs a real-device test after the QR generator is deployed. The QR image uses high contrast, a local QR library, larger dimensions, and a public production URL, but actual scan behaviour must be confirmed on several devices.
