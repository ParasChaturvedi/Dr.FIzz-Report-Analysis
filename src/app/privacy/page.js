import LegalPage from "../components/legal/LegalPage";

export const metadata = { title: "Privacy policy | DoctorFizz", description: "How DoctorFizz collects, uses and protects data, including data from Google APIs." };

const H = ({ children }) => <h2 style={{ fontSize: 22, margin: "32px 0 8px" }}>{children}</h2>;

export default function PrivacyPage() {
  return (
    <LegalPage title="Privacy policy" updated="10 December 2026">
      <p>DoctorFizz (app.doctorfizz.com) is an SEO and AI search visibility tool operated by Itzfizz Digital, India ("we", "us"). This policy explains what data we collect, why, and how you control it.</p>

      <H>Data we collect</H>
      <ul>
        <li><b>Account data:</b> your name, email address and, if you sign in with Google, your Google profile name and picture.</li>
        <li><b>Website data:</b> public pages of the websites you add, and, when you install the DoctorFizz WordPress plugin, page titles, addresses and SEO settings of that site.</li>
        <li><b>Data from connected services</b> that you choose to connect: Google Search Console, Google Analytics 4, Google Tag Manager, Bing Webmaster Tools and Microsoft Clarity.</li>
        <li><b>Usage data:</b> actions you take in the app, used for security, support and billing.</li>
      </ul>

      <H>Data from Google APIs</H>
      <p>If you connect your Google account, DoctorFizz asks for these permissions:</p>
      <ul>
        <li><b>Google Search Console</b> (webmasters): read search performance, indexing and sitemap data for sites you have verified, and submit your sitemap when you ask us to.</li>
        <li><b>Google Analytics</b> (analytics.readonly): read traffic and conversion reports for the properties you choose.</li>
        <li><b>Google Tag Manager</b> (tagmanager.readonly): read the container, tags and triggers you choose, to check that tracking is installed correctly. We never change or publish tags.</li>
        <li><b>Basic profile</b> (openid, email, profile): to sign you in.</li>
      </ul>
      <p>We use this data only to show you reports and recommendations for your own websites inside DoctorFizz. We do not sell it, use it for advertising, or share it with anyone except the service providers listed below that host and run the app. People at DoctorFizz do not read this data, except with your permission for support, for security reasons, or where the law requires it.</p>
      <p>DoctorFizz's use and transfer of information received from Google APIs to any other app will adhere to the <a href="https://developers.google.com/terms/api-services-user-data-policy" style={{ color: "#C35328" }}>Google API Services User Data Policy</a>, including the Limited Use requirements.</p>

      <H>How we use data</H>
      <ul>
        <li>To run audits, measure SEO and AI search visibility, and write recommendations for your sites.</li>
        <li>To apply changes on your WordPress site only after you approve them, with a change log and rollback.</li>
        <li>To keep the service secure, give support and send account emails.</li>
      </ul>

      <H>Service providers</H>
      <p>We use trusted providers to host and run DoctorFizz: Vercel (hosting), MongoDB Atlas (database), Hostinger (servers), DataForSEO (search data) and Anthropic (AI analysis of public website content and search data). They process data only on our instructions.</p>

      <H>Storage and security</H>
      <p>Data is encrypted in transit. Google access tokens are stored encrypted and used only by our servers. API keys for the WordPress plugin are stored as one-way hashes.</p>

      <H>Retention and deletion</H>
      <p>We keep data while your account is active. You can disconnect Google at any time in the app on the Connections screen or at <a href="https://myaccount.google.com/permissions" style={{ color: "#C35328" }}>myaccount.google.com/permissions</a>; we then stop reading Google data and delete the stored tokens. To delete your account and its data, email us and we will do it within 30 days.</p>

      <H>Contact</H>
      <p>Itzfizz Digital, India. Email: <a href="mailto:info@itzfizz.com" style={{ color: "#C35328" }}>info@itzfizz.com</a></p>
    </LegalPage>
  );
}
