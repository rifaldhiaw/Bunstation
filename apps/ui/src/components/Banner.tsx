interface ErrorBannerProps {
  message: string;
  onRetry?: () => void;
}

export function ErrorBanner({ message, onRetry }: ErrorBannerProps) {
  return (
    <div className="error-banner" role="alert">
      <p className="error-banner__text">{message}</p>
      {onRetry ? (
        <button
          type="button"
          className="btn btn--quiet btn--small"
          onClick={onRetry}
        >
          Try again
        </button>
      ) : null}
    </div>
  );
}
