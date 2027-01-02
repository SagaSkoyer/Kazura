import { StaticPage } from '@/components/static-page';
import { DISCORD_URL } from '@/lib/links';

const LAST_UPDATED = 'December 31, 2026';

export default function PrivacyPage() {
  return (
    <StaticPage>
      <div>
        <h1 className="text-3xl font-semibold mb-2">Privacy Policy</h1>
        <p className="text-sm text-muted-foreground">Last updated: {LAST_UPDATED}</p>
      </div>

      <section className="space-y-3">
        <p>
          Kazura is a language-learning reading tool and browser extension. This
          policy explains what information Kazura collects, how it is used, where
          it is stored, and the choices available to you.
        </p>
      </section>

      <section className="space-y-3">
        <h2 className="text-xl font-semibold">Information we collect</h2>
        <ul className="list-disc pl-6 space-y-2">
          <li>
            <strong>Account information.</strong> We receive your username and password
            when you create an account. An email address is not required; if you gave one
            when signing up, we store it. Passwords are transmitted
            over an encrypted connection and stored only as a secure hash. The
            extension stores a session token locally so it can keep you signed in.
          </li>
          <li>
            <strong>Reading content.</strong> Texts and documents you import or read
            in Kazura, selected caption text, subtitle tracks, and related video
            metadata may be processed or stored so Kazura can provide translation,
            parsing, reading, and study-card features.
          </li>
          <li>
            <strong>Learning data.</strong> Vocabulary, saved sentences, reading
            progress, and related settings are stored so the app can track your
            learning over time.
          </li>
          <li>
            <strong>Webtoon links.</strong> When you add a webtoon to your Library,
            Kazura stores its web address and updates it to the last page you opened on
            that site, so you can pick up where you left off on any device. Pages on
            other sites are not recorded, and removing the webtoon deletes its address.
          </li>
          <li>
            <strong>Video activity statistics.</strong> When you are signed in and a
            supported video is playing, Kazura records watch-time totals by date,
            language, and supported video source. Watch-time statistics are collected
            for the sole purpose of giving users access to their own learning analytics.
          </li>
          <li>
            <strong>Flash-card media.</strong> When you choose to mine a caption into a
            flash card, the extension may capture a short audio clip and screenshot from
            the active video tab. Audio clips and screenshots are stored server-side for
            the sole purpose of enriching the user's flash-card content and facilitating
            cross-device syncing.
          </li>
          <li>
            <strong>Local files.</strong> Videos, subtitles, and dictionaries you choose
            in the local player are processed on your device. A local video's extracted
            audio may be sent to Kazura only when you explicitly request caption
            generation, and user-selected flash-card media may be stored as described
            above. Kazura does not upload the complete local video file.
          </li>
        </ul>
      </section>

      <section className="space-y-3">
        <h2 className="text-xl font-semibold">Browser extension access</h2>
        <p>
          The Kazura extension runs only on the supported video services identified
          in its Chrome Web Store listing. It uses access to the active tab to display
          the learning interface and, only after a user action, to record short tab-audio
          clips and capture screenshots for flash cards. It also communicates with the
          Kazura service, downloads user-selected dictionary data, and can send cards
          to AnkiConnect running locally on your computer.
        </p>
        <p>
          Extension settings, dictionary data, vocabulary state, playback progress,
          authentication state, draft cards, and delivery queues may be stored locally
          in Chrome. Information processed or stored only on your device remains subject
          to this policy even when it is not transmitted to Kazura.
        </p>
      </section>

      <section className="space-y-3">
        <h2 className="text-xl font-semibold">How we use your information</h2>
        <p>
          We use your data only to operate Kazura: signing you in, saving your
          reading material and progress, providing caption and vocabulary features,
          generating user-requested study content, synchronizing your account, showing
          your own analytics, delivering cards to Anki, and maintaining the security and
          reliability of the service.
        </p>
        <p>
          We do <strong>not</strong> sell, rent, or trade your personal data, and we
          do not use it for advertising or any other commercial purpose.
        </p>
      </section>

      <section className="space-y-3">
        <h2 className="text-xl font-semibold">Service providers and data sharing</h2>
        <p>
          We use service providers only as needed to operate Kazura. These include
          Google for language or text-to-speech services, OpenAI for
          user-requested transcription, and infrastructure providers for application
          hosting, databases, and object storage. These providers may process
          the limited information needed to perform the requested service on our behalf.
          We do not share user data with advertising platforms or data brokers.
        </p>
        <p>
          AnkiConnect communication is sent directly to the Anki application running on
          your own computer. Supported video services continue to process information
          under their own privacy policies when you use their websites.
        </p>
      </section>

      <section className="space-y-3">
        <h2 className="text-xl font-semibold">Data retention and deletion</h2>
        <p>
          We keep account and learning data while your account is active and for only as
          long as needed to provide the service, maintain security, or meet legal
          obligations. Flash-card media is retained while it remains associated with
          your saved content or is needed for synchronization. You may remove saved
          content from Kazura, and you may request deletion of your account and its
          associated server-side data by contacting us. Uninstalling the extension
          removes Chrome-managed extension storage from that browser but does not, by
          itself, delete your Kazura account.
        </p>
      </section>

      <section className="space-y-3">
        <h2 className="text-xl font-semibold">Security</h2>
        <p>
          Kazura uses encrypted HTTPS connections for data sent to its servers and
          uses access controls designed to keep account data and stored flash-card media
          private. No method of transmission or storage can be guaranteed completely
          secure, but we limit collection and access to what is needed to operate the
          service.
        </p>
      </section>

      <section className="space-y-3">
        <h2 className="text-xl font-semibold">Changes to this policy</h2>
        <p>
          We may update this policy from time to time. Changes will be posted on this
          page with an updated date above.
        </p>
      </section>

      <section className="space-y-3">
        <h2 className="text-xl font-semibold">Contact</h2>
        <p>
          Questions about this policy? Reach us through the{' '}
          <a
            href={DISCORD_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="underline"
          >
            Kazura Discord
          </a>
          .
        </p>
      </section>
    </StaticPage>
  );
}
