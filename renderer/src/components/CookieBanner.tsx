import { useEffect, useState } from 'react';
import { initAnalytics, grantConsent, declineConsent } from '../utils/analytics';

function CookieBanner() {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    initAnalytics(() => setVisible(true));
  }, []);

  if (!visible) return null;

  const handleAccept = () => {
    setVisible(false);
    grantConsent();
  };

  const handleDecline = () => {
    setVisible(false);
    declineConsent();
  };

  return (
    <div id="cookie-banner" className="cookie-banner" role="region" aria-labelledby="cookie-text">
      <p id="cookie-text">
        This app uses Google Analytics to understand how visitors use it. With your consent, Google Analytics may collect usage data for that purpose.
      </p>
      <div className="cookie-actions">
        <button id="cookie-accept" className="btn-primary" type="button" onClick={handleAccept}>
          Accept
        </button>
        <button id="cookie-decline" className="btn-secondary" type="button" onClick={handleDecline}>
          Decline
        </button>
      </div>
    </div>
  );
}

export default CookieBanner;
