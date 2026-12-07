import { MIGRATIONS } from '../migrations';
import { CURRENT_SCHEMA_VERSION } from '../schema';

describe('migrations', () => {
  it('has unique, strictly increasing versions', () => {
    const versions = MIGRATIONS.map((m) => m.version);
    expect(new Set(versions).size).toBe(versions.length);
    expect(versions).toEqual([...versions].sort((a, b) => a - b));
  });

  it('starts at 1 and has no gaps', () => {
    MIGRATIONS.forEach((migration, index) => {
      expect(migration.version).toBe(index + 1);
    });
  });

  it('agrees with CURRENT_SCHEMA_VERSION', () => {
    expect(MIGRATIONS[MIGRATIONS.length - 1]!.version).toBe(CURRENT_SCHEMA_VERSION);
  });
});
