// Vitest setup for the server project: quiet logs. Each test file still calls setupTestDb().
process.env.APP_ENV = 'test';
