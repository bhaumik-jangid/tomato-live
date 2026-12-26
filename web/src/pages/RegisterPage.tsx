import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { ApiError, registerApi } from '../api/client';
import { roleHomePath, useAuth } from '../hooks/useAuth';

type SelfRole = 'customer' | 'restaurant' | 'rider';

export function RegisterPage() {
  const { setAuth } = useAuth();
  const navigate = useNavigate();

  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<SelfRole>('customer');
  const [lat, setLat] = useState('');
  const [lng, setLng] = useState('');
  const [capacity, setCapacity] = useState('2');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const errs: Record<string, string> = {};
    if (!name.trim()) errs.name = 'Name is required.';
    if (!email.trim()) errs.email = 'Email is required.';
    if (password.length < 8) errs.password = 'Password must be at least 8 characters.';

    const hasLat = lat.trim().length > 0;
    const hasLng = lng.trim().length > 0;
    if (role === 'restaurant' && (!hasLat || !hasLng)) {
      errs.location = 'Latitude and longitude are required for restaurants.';
    } else if (hasLat !== hasLng) {
      errs.location = 'Provide both latitude and longitude, or leave both blank.';
    }

    const parsedLat = hasLat ? Number(lat) : undefined;
    const parsedLng = hasLng ? Number(lng) : undefined;
    if (hasLat && (parsedLat === undefined || !Number.isFinite(parsedLat) || parsedLat < -90 || parsedLat > 90)) {
      errs.location = 'Latitude must be between -90 and 90.';
    }
    if (hasLng && (parsedLng === undefined || !Number.isFinite(parsedLng) || parsedLng < -180 || parsedLng > 180)) {
      errs.location = 'Longitude must be between -180 and 180.';
    }

    const parsedCap = Number(capacity);
    if (role === 'rider' && (!Number.isInteger(parsedCap) || parsedCap < 1 || parsedCap > 5)) {
      errs.capacity = 'Capacity must be an integer between 1 and 5.';
    }

    setFieldErrors(errs);
    if (Object.keys(errs).length > 0) return;

    setPending(true);
    setError(null);
    try {
      const auth = await registerApi({
        name: name.trim(),
        email: email.trim(),
        password,
        role,
        ...(parsedLat !== undefined && parsedLng !== undefined
          ? { location: { lat: parsedLat, lng: parsedLng } }
          : {}),
        ...(role === 'rider' ? { capacity: parsedCap } : {}),
      });
      setAuth(auth);
      void navigate(roleHomePath(auth.user.role), { replace: true });
    } catch (err) {
      if (err instanceof ApiError) {
        const apiFields: Record<string, string> = {};
        for (const d of err.details) {
          if (d.path) apiFields[d.path] = d.message;
        }
        setFieldErrors(apiFields);
        setError(err.message);
      } else {
        setError('Unable to create account. Please try again.');
      }
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="auth-page">
      <div className="auth-card stack">
        <div>
          <div className="row" style={{ gap: '0.45rem' }}>
            <span className="brand-dot" aria-hidden="true" />
            <span className="muted" style={{ fontWeight: 700 }}>
              Tomato Live
            </span>
          </div>
          <h1>Create account</h1>
          <p className="muted" style={{ margin: 0 }}>
            Join as a customer, restaurant, or rider.
          </p>
        </div>

        {error && (
          <div className="banner banner-error" role="alert">
            {error}
          </div>
        )}

        <form className="stack" onSubmit={(e) => void handleSubmit(e)} noValidate>
          <div className="field">
            <label htmlFor="reg-name">Name</label>
            <input
              id="reg-name"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              disabled={pending}
            />
            {fieldErrors.name && <span className="field-error">{fieldErrors.name}</span>}
          </div>

          <div className="field">
            <label htmlFor="reg-email">Email</label>
            <input
              id="reg-email"
              type="email"
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              disabled={pending}
            />
            {fieldErrors.email && <span className="field-error">{fieldErrors.email}</span>}
          </div>

          <div className="field">
            <label htmlFor="reg-password">Password (min 8 chars)</label>
            <input
              id="reg-password"
              type="password"
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={pending}
            />
            {fieldErrors.password && <span className="field-error">{fieldErrors.password}</span>}
          </div>

          <div className="field">
            <label htmlFor="reg-role">Role</label>
            <select
              id="reg-role"
              value={role}
              onChange={(e) => setRole(e.target.value as SelfRole)}
              disabled={pending}
            >
              <option value="customer">Customer</option>
              <option value="restaurant">Restaurant</option>
              <option value="rider">Rider</option>
            </select>
          </div>

          {(role === 'restaurant' || role === 'customer') && (
            <div className="field">
              <label>
                Location {role === 'restaurant' ? '(required)' : '(optional default drop)'}
              </label>
              <div className="row" style={{ flexWrap: 'nowrap' }}>
                <input
                  type="number"
                  step="any"
                  placeholder="Lat (e.g. 28.6139)"
                  value={lat}
                  onChange={(e) => setLat(e.target.value)}
                  disabled={pending}
                />
                <input
                  type="number"
                  step="any"
                  placeholder="Lng (e.g. 77.2090)"
                  value={lng}
                  onChange={(e) => setLng(e.target.value)}
                  disabled={pending}
                />
              </div>
              {fieldErrors.location && <span className="field-error">{fieldErrors.location}</span>}
            </div>
          )}

          {role === 'rider' && (
            <div className="field">
              <label htmlFor="reg-capacity">Max concurrent orders (1–5)</label>
              <input
                id="reg-capacity"
                type="number"
                min={1}
                max={5}
                value={capacity}
                onChange={(e) => setCapacity(e.target.value)}
                disabled={pending}
              />
              {fieldErrors.capacity && <span className="field-error">{fieldErrors.capacity}</span>}
            </div>
          )}

          <button type="submit" className="btn btn-primary" disabled={pending}>
            {pending ? 'Creating account…' : 'Create account'}
          </button>
        </form>

        <p className="muted" style={{ margin: 0, textAlign: 'center' }}>
          Already have an account? <Link to="/login">Sign in</Link>
        </p>
      </div>
    </div>
  );
}
