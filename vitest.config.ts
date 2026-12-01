import { defineConfig } from 'vitest/config';

// Integration tests share one throwaway database and TRUNCATE it, so test files must not run in parallel.
export default defineConfig({ test: { fileParallelism: false } });
