export type SqlValue = string | number | null;
export type SqlRow = Record<string, unknown>;

export interface CaseSql {
  one(statement: string, ...args: SqlValue[]): SqlRow | undefined;
  all(statement: string, ...args: SqlValue[]): SqlRow[];
  write(statement: string, ...args: SqlValue[]): void;
  transaction<T>(run: () => T): T;
}
