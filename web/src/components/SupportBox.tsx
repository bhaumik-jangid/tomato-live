import { useState, type FormEvent } from 'react';
import { ApiError, askSupportApi } from '../api/client';
import type { SupportResponse } from '../api/types';
import { StatusBadge } from './StateViews';

export function SupportBox({ token, orderId }: { token: string; orderId: string }) {
  const [question, setQuestion] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reply, setReply] = useState<SupportResponse | null>(null);

  const submitQuestion = async () => {
    const trimmed = question.trim();
    if (!trimmed) {
      setError('Please enter a question.');
      return;
    }
    setPending(true);
    setError(null);
    try {
      const res = await askSupportApi(token, trimmed, orderId);
      setReply(res);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not reach support right now.');
    } finally {
      setPending(false);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submitQuestion();
  };

  return (
    <section className="card stack" aria-label="Order support">
      <div>
        <h2 style={{ margin: 0, fontSize: '1.1rem' }}>Need help with this order?</h2>
        <p className="muted" style={{ margin: '0.2rem 0 0' }}>
          Ask about your current status or any delay.
        </p>
      </div>

      <form className="stack" onSubmit={handleSubmit}>
        <div className="field">
          <label htmlFor="support-question">Question</label>
          <textarea
            id="support-question"
            rows={2}
            maxLength={500}
            placeholder="Why is my order taking longer than expected?"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            disabled={pending}
          />
        </div>
        <button type="submit" className="btn btn-primary" disabled={pending || !question.trim()}>
          {pending ? 'Asking…' : 'Ask Support'}
        </button>
      </form>

      {error && (
        <div className="banner banner-error row-between" role="alert">
          <span>{error}</span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void submitQuestion()}
            disabled={pending}
          >
            Retry
          </button>
        </div>
      )}

      {reply && (
        <div className="card" style={{ background: 'var(--surface-muted)', boxShadow: 'none' }}>
          <div className="row-between" style={{ marginBottom: '0.5rem' }}>
            <div className="row">
              {reply.status && <StatusBadge status={reply.status} />}
              {reply.delay_reason && <span className="badge badge-pending">{reply.delay_reason}</span>}
            </div>
            <span className={`badge badge-${reply.source}`}>{reply.source}</span>
          </div>
          <p style={{ margin: 0 }}>{reply.answer}</p>
        </div>
      )}
    </section>
  );
}
