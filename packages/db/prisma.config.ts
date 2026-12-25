import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  datasource: {
    // Not Prisma's env(): that throws when the variable is missing, and
    // npm ci generates the client with no database URL set.
    url: process.env.DATABASE_URL,
  },
});
