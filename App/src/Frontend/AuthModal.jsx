import { useEffect, useState } from 'react';
import { api, setSession } from './api.js';
import '../Styling/AuthModal.css';

const STEPS = {
  signup: { title: 'Create your account', fields: ['name', 'email', 'phone', 'language', 'password', 'confirm'], button: 'Create account' },
  signin: { title: 'Sign in', fields: ['name', 'password'], button: 'Sign in' },
};

const FIELDS = {
  name: { label: 'Unique name', type: 'text', autoComplete: 'username', placeholder: 'e.g. aarav_kumar' },
  email: { label: 'Gmail address', type: 'email', autoComplete: 'email', placeholder: 'you@gmail.com' },
  phone: { label: 'Phone number (10 digits)', type: 'tel', pattern: '[0-9]{10}', maxLength: 10, autoComplete: 'tel-national', placeholder: '9876543210' },
  language: { label: 'Preferred language', options: ['English', 'Hindi', 'Tamil', 'Hinglish'] },
  password: { label: 'Password (min 8 chars)', type: 'password', minLength: 8, autoComplete: 'current-password' },
  confirm: { label: 'Confirm password', type: 'password', minLength: 8, autoComplete: 'new-password' },
};

export default function AuthModal({ initialStep = 'signin', onClose, onSignedIn }) {
  const [step, setStep] = useState(initialStep);
  const [form, setForm] = useState({});
  const [message, setMessage] = useState('');
  const [isError, setIsError] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setStep(initialStep);
    setForm({});
    setMessage('');
    setIsError(false);
  }, [initialStep]);

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setMessage('');
    setIsError(false);
    try {
      if (step === 'signup') {
        if (form.password !== form.confirm) throw new Error('Passwords do not match.');
        await api('signup', form);
        setForm({ name: form.name });
        setStep('signin');
        setMessage('Account created! Sign in with your name and password.');
      } else {
        const data = await api('signin', { name: form.name, password: form.password });
        setSession('customer', data.token, data.user);
        onSignedIn(data.user);
      }
    } catch (err) {
      setIsError(true);
      setMessage(err.message);
    } finally {
      setBusy(false);
    }
  }

  const current = STEPS[step];

  return (
    <div className="overlay" onClick={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
        <button type="button" className="close" aria-label="Close" disabled={busy} onClick={onClose}>×</button>
        <h2 id="modal-title">{current.title}</h2>

        <form key={step} onSubmit={submit}>
          {current.fields.map((key, i) => {
            const { label, options, ...props } = FIELDS[key];
            const shared = {
              required: true,
              autoFocus: i === 0,
              value: form[key] || '',
              onChange: (e) => setForm({ ...form, [key]: e.target.value }),
            };
            return (
              <label key={key}>
                {label}
                {options ? (
                  <select {...shared}>
                    <option value="" disabled>Choose a language</option>
                    {options.map((o) => <option key={o}>{o}</option>)}
                  </select>
                ) : (
                  <input {...props} {...shared} />
                )}
              </label>
            );
          })}
          <button type="submit" className="primary" disabled={busy}>
            {busy ? 'Please wait…' : current.button}
          </button>
        </form>

        {message && (
          <p className={`message ${isError ? 'message-error' : ''}`} role="status">{message}</p>
        )}

        <button
          type="button"
          className="link"
          disabled={busy}
          onClick={() => { setStep(step === 'signup' ? 'signin' : 'signup'); setMessage(''); setIsError(false); }}
        >
          {step === 'signup' ? 'Already have an account? Sign In' : 'New here? Create an account'}
        </button>
      </div>
    </div>
  );
}
