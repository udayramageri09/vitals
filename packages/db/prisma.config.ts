import { defineConfig } from 'prisma/config';

// Generating the client needs no database. The connection URL is added
// here with the first migration.
export default defineConfig({
  schema: 'prisma/schema.prisma',
});
