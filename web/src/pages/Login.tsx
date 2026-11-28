import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, session, type User } from '../api';
import { ErrorBox } from '../ui';

export function Login() {
  const nav = useNavigate();
  const [accounts, setAccounts] = useState<any[]>([]);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('password');
  const [error, setError] = useState<unknown>();
  useEffect(() => {
    api('identity/demo/accounts').then(setAccounts, () => undefined);
  }, []);
  const login = async (u = username) => {
    try {
      const r = await api<{ token: string; user: User }>('identity/auth/login', { method: 'POST', json: { username: u, password } });
      session.set(r.token, r.user);
      location.href = '/';
    } catch (e) {
      setError(e);
    }
  };
  return (
    <div className="narrow">
      <h1>SkillPass</h1>
      <p>Sign in. Employers checking a certificate do not need an account — <a onClick={() => nav('/verify')}>verify a certificate</a>.</p>
      <form onSubmit={(e) => (e.preventDefault(), login())}>
        <input placeholder="username" value={username} onChange={(e) => setUsername(e.target.value)} />
        <input placeholder="password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
        <button>Sign in</button>
      </form>
      <ErrorBox error={error} />
      <h3>Demo accounts (password: <code>password</code>)</h3>
      <table>
        <tbody>
          {accounts.map((a) => (
            <tr key={a.username}>
              <td><button className="link" onClick={() => login(a.username)}>{a.username}</button></td>
              <td>{a.name}</td>
              <td>{a.role}</td>
              <td>{a.districtId ?? ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
