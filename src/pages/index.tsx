export default function HomePage() {
  return (
    <>
      <div className="auth-header-block">
        <span className="auth-eyebrow">
          <span className="auth-eyebrow-dot" />
          Single sign-on
        </span>
        <h1 className="auth-h1">One sign-in for every Remy app</h1>
        <p className="auth-lead">
          Use your Google account or a 6-digit email code. No passwords to remember, no separate
          accounts to manage.
        </p>
      </div>

      <div className="row-actions">
        <a href="/sign-in" className="btn primary lg">
          Sign in
        </a>
        <a href="/account" className="btn lg">
          View account
        </a>
      </div>

      <div className="list-panel" aria-label="How it works">
        <div className="list-row">
          <span className="list-icon" aria-hidden="true">
            <svg
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
            >
              <path d="M4 6h16v12H4z" />
              <path d="m4 7 8 6 8-6" />
            </svg>
          </span>
          <div className="list-body">
            <span className="list-title">Google or 6-digit email code</span>
            <span className="list-desc">
              Pick Continue with Google, or enter your email to get a one-time code.
            </span>
          </div>
        </div>
        <div className="list-row">
          <span className="list-icon" aria-hidden="true">
            <svg
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
            >
              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
            </svg>
          </span>
          <div className="list-body">
            <span className="list-title">Identity only</span>
            <span className="list-desc">
              Shares only your verified email, display name, and account ID. Each app controls its
              own permissions.
            </span>
          </div>
        </div>
      </div>
    </>
  );
}
