# Inkwell workspace

This is an editable Node.js ES module project. Use Node 22.13 or newer, npm ci, npm test and npm start from this folder. There is no browser bundling step. The live application uses public/index.html, public/app.js and related browser modules. The root index.html is the guide. The HTTP entry point is server.js. Storage and model adapters live in lib/. The Dockerfile and compose.yaml use the checked-out source. Rebuild after editing.

Use synthetic stories in an isolated library for testing. Set INKWELL_BOOKS to an absolute temporary path ending in /books. Settings live one level above that folder. Keep books, settings, local backups, credentials and models out of Git. Run the test suite before committing.

The original upstream is the upstream remote. The working repository is origin. Check the current branch and local changes before editing. Preserve the MIT notice, existing book formats, offline writing and approval before replacing prose.

Model routing and Ollama capabilities are in lib/workflow.js. Agentic editorial schemas, specialist lenses and verification prompts live in lib/agents.js. Context estimates are in public/budget.js. Shared word-level diff helpers live in public/diff.js. The review editor lives in public/review.js and public/editorial.js. Portable SQLite snapshots are handled by lib/database.js and lib/backup.js. Keep thinking data separate from prose, reports and logs.
