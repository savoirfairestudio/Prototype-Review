# Prototype review

A private place for clients to review website prototypes. It is a static site: GitHub Pages hosts it, and Supabase handles sign-in, saved data and private files.

## Files
- `index.html`: the app
- `backend.js`: sign-in, saving, private files and sharing
- `config.js`: the Supabase address and publishable key (public by design)
- `setup/schema.sql`: the database tables and access rules (already applied to the live project)
- `vendor/`: supabase-js 2.121.0, fflate 0.8.2, html-to-image 1.11.11

## Rules to keep
- Never add a Supabase secret or `service_role` key, or a Google client secret, to this repo.
- Don't add client prototypes to this repo. Upload them in the app, where they stay private.
- In Supabase, keep "Confirm email" switched on. Access is granted by email address, so addresses must be verified.
