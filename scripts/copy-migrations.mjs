// Copies the SQL migration files next to the compiled JavaScript.
import { cpSync } from 'node:fs';

cpSync('src/db/migrations', 'dist/db/migrations', { recursive: true });
