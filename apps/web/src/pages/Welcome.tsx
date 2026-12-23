import { AuthCard } from '../components/AuthCard';
import { Icon } from '../components/Icon';
import { isStandalone } from '../lib/install';
import { navigate } from '../lib/router';
import '../start.css';

/** First screen for signed-out visitors. Sign-in and sign-up are the same step: a phone number and a code. */
export function Welcome() {
  return (
    <AuthCard title="فضای امن درمان، از اولین نوبت تا آخرین جلسه"
      footer={isStandalone() ? undefined : (
        <button className="link start-install" onClick={() => navigate('/install')}><Icon name="download" size={18} />نصب روی گوشی</button>
      )}>
      <button className="primary" onClick={() => navigate('/login')}>ورود یا ثبت‌نام</button>
    </AuthCard>
  );
}
