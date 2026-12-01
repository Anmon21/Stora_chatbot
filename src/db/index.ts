import pg from 'pg';

export function createPool(url: string) {
  return new pg.Pool({ connectionString: url, max: 10, connectionTimeoutMillis: 5000 });
}
export type Pool = pg.Pool;
