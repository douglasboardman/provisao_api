import { permiteLoginLocal } from './login-local';

describe('login local sem desafio de MFA', () => {
  const ambiente = {
    NODE_ENV: 'development',
    npm_lifecycle_event: 'start:dev',
    HOST: '127.0.0.1',
    FRONTEND_URL: 'http://localhost:3001',
    DATABASE_URL: 'postgresql://127.0.0.1:15434/espelho',
    DEV_MFA_SKIP_LOGIN_USER_ID: 'admin',
  };
  const conta = {
    id: 'admin',
    perfil: 'ADMINISTRADOR' as const,
    mfa_reinscricao_obrigatoria: false,
    igreja: { mfa_obrigatorio: false },
  };

  it('aceita a conta indicada no ambiente local', () => {
    expect(permiteLoginLocal(conta, ambiente)).toBe(true);
  });

  it.each([
    { NODE_ENV: 'production' },
    { NODE_ENV: undefined },
    { npm_lifecycle_event: 'start:prod' },
    { HOST: '0.0.0.0' },
    { FRONTEND_URL: 'http://localhost.example.invalid' },
    { DATABASE_URL: 'postgresql://db.example.invalid/provisao' },
    { DATABASE_URL: 'postgresql://127.0.0.1/espelho?host=db.example.invalid' },
    { DATABASE_URL: undefined },
    { DEV_MFA_SKIP_LOGIN_USER_ID: undefined },
    { DEV_MFA_SKIP_LOGIN_USER_ID: 'outra-conta' },
  ])('mantém o desafio com %j', (alteracao) => {
    expect(permiteLoginLocal(conta, { ...ambiente, ...alteracao })).toBe(false);
  });

  it.each([
    { perfil: 'COMUM' as const },
    { perfil: 'AUDITOR' as const },
    { mfa_reinscricao_obrigatoria: true },
    { igreja: { mfa_obrigatorio: true } },
  ])('respeita o perfil e a política de MFA com %j', (alteracao) => {
    expect(permiteLoginLocal({ ...conta, ...alteracao }, ambiente)).toBe(false);
  });
});
