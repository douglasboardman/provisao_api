import type { usuarios_perfil } from '@prisma/client';

// A sessão continua identificável se a instância for reiniciada sem a opção local.
export const PREFIXO_SESSAO_LOCAL = 'dev-sem-mfa-';

type Conta = {
  id: string;
  perfil: usuarios_perfil;
  mfa_reinscricao_obrigatoria: boolean;
  igreja: { mfa_obrigatorio: boolean };
};

export function permiteLoginLocal(conta: Conta, env = process.env): boolean {
  if (
    env.NODE_ENV !== 'development' ||
    env.npm_lifecycle_event !== 'start:dev' ||
    (env.HOST ?? '127.0.0.1') !== '127.0.0.1' ||
    !env.DEV_MFA_SKIP_LOGIN_USER_ID ||
    env.DEV_MFA_SKIP_LOGIN_USER_ID !== conta.id ||
    conta.perfil !== 'ADMINISTRADOR' ||
    conta.mfa_reinscricao_obrigatoria ||
    conta.igreja.mfa_obrigatorio
  ) {
    return false;
  }

  try {
    const frontend = new URL(env.FRONTEND_URL ?? 'http://localhost:3001');
    const banco = new URL(env.DATABASE_URL ?? '');
    return (
      frontend.protocol === 'http:' &&
      ['localhost', '127.0.0.1'].includes(frontend.hostname) &&
      ['postgresql:', 'postgres:'].includes(banco.protocol) &&
      banco.hostname === '127.0.0.1' &&
      !banco.searchParams.has('host')
    );
  } catch {
    return false;
  }
}
