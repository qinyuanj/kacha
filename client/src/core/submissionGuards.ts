// 提交阻断按独立作用域合成：数据根迁移与更新准备各自挂/清自己的守卫，不互相误清。
export type SubmissionGuard = () => void;

export interface ScopedSubmissionGuard {
  set(guard: SubmissionGuard | null): void;
}

export interface SubmissionGuardHub {
  scope(name: string): ScopedSubmissionGuard;
}

/**
 * 把所有作用域的非空守卫合成一个传给运行器的单一守卫。
 * 某个作用域传 null 只移除自己；只有全部作用域都解除时才向运行器传 null。
 */
export function createSubmissionGuardHub(install: (guard: SubmissionGuard | null) => void): SubmissionGuardHub {
  const guards = new Map<string, SubmissionGuard>();
  const scopes = new Map<string, ScopedSubmissionGuard>();
  let installed = false;

  const sync = (): void => {
    if (guards.size === 0) {
      if (!installed) return;
      installed = false;
      install(null);
      return;
    }
    installed = true;
    const active = [...guards.values()];
    install(() => { for (const guard of active) guard(); });
  };

  return {
    scope(name: string): ScopedSubmissionGuard {
      const existing = scopes.get(name);
      if (existing) return existing;
      const handle: ScopedSubmissionGuard = {
        set(guard) {
          if (guard) {
            guards.set(name, guard);
            sync();
            return;
          }
          if (guards.delete(name)) sync();
        },
      };
      scopes.set(name, handle);
      return handle;
    },
  };
}
