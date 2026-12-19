import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'schema.prisma',
  datasource: { url: 'mysql://root@127.0.0.1:3306/unused' },
});
