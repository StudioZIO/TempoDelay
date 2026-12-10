import { Logo } from './Logo';
import { useCookieConsent } from './CookieConsent';
import {
  FOOTER_LINKS,
  INSTAGRAM_URL,
  KVR_MASTERING_URL,
  KVR_TEMPO_DELAY_URL,
  YOUTUBE_URL,
} from '../data/navigation';

export const SiteFooter = () => {
  const { toggle } = useCookieConsent();

  return (
    <footer className="site-footer">
      <div className="shell inner">
        <div className="footer-brand">
          <Logo size="sm" />
          <div className="footer-tools">
          <a
            className="social-link"
            href={YOUTUBE_URL}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="YouTube — @StudioZIO-plugins"
          >
            <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <rect x="2.5" y="5.5" width="19" height="13" rx="3.5" stroke="currentColor" strokeWidth="1.8" />
              <path d="M10.5 9.3v5.4l4.7-2.7-4.7-2.7z" fill="currentColor" />
            </svg>
          </a>
          <a
            className="social-link"
            href={INSTAGRAM_URL}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Instagram — studio_zio_plugin"
          >
            <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <rect x="3" y="3" width="18" height="18" rx="5" stroke="currentColor" strokeWidth="1.8" />
              <circle cx="12" cy="12" r="4.2" stroke="currentColor" strokeWidth="1.8" />
              <circle cx="17.4" cy="6.7" r="1.1" fill="currentColor" />
            </svg>
          </a>
          <a
            className="kvr-link"
            href={KVR_MASTERING_URL}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Mastering Suite — KVR Audio"
            title="Mastering Suite — KVR Audio"
          >
            <svg viewBox="0 0 62 22" aria-hidden="true">
              <text x="2" y="16" fill="currentColor" fontFamily="monospace" fontSize="12" fontWeight="700" letterSpacing="0.5">KVR·MS</text>
            </svg>
          </a>
          <a
            className="kvr-link"
            href={KVR_TEMPO_DELAY_URL}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Tempo Delay — KVR Audio"
            title="Tempo Delay — KVR Audio"
          >
            <svg viewBox="0 0 62 22" aria-hidden="true">
              <text x="2" y="16" fill="currentColor" fontFamily="monospace" fontSize="12" fontWeight="700" letterSpacing="0.5">KVR·TD</text>
            </svg>
          </a>
          </div>
        </div>

        <nav aria-label="Footer">
          <ul>
            {FOOTER_LINKS.map((link) => (
              <li key={link.label}>
                <a href={link.href} {...(link.active ? { 'aria-current': 'page' as const } : {})}>
                  {link.label}
                </a>
              </li>
            ))}
            <li>
              <button type="button" className="consent-reopen" onClick={toggle}>
                Cookies
              </button>
            </li>
          </ul>
        </nav>

        <p className="copy">© 2026</p>
      </div>
    </footer>
  );
};
