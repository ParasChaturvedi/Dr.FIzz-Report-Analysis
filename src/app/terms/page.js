import LegalPage from "../components/legal/LegalPage";

export const metadata = { title: "Terms of service | DoctorFizz", description: "Terms for using DoctorFizz." };

const H = ({ children }) => <h2 style={{ fontSize: 22, margin: "32px 0 8px" }}>{children}</h2>;

export default function TermsPage() {
  return (
    <LegalPage title="Terms of service" updated="10 December 2026">
      <p>These terms apply to DoctorFizz (app.doctorfizz.com) and the DoctorFizz WordPress plugin, operated by Itzfizz Digital, India. By using DoctorFizz you agree to them.</p>

      <H>The service</H>
      <p>DoctorFizz audits websites, measures their visibility in search engines and AI answer engines, and gives recommendations. With the WordPress plugin, it can apply approved changes to your site with a change log and rollback.</p>

      <H>Your account</H>
      <p>Keep your login and plugin API keys private. You are responsible for activity on your account. Only add websites and connect accounts you own or are authorised to manage.</p>

      <H>Your content and data</H>
      <p>You keep all rights to your websites and data. You allow us to process them only to provide the service, as described in our <a href="/privacy" style={{ color: "#C35328" }}>privacy policy</a>.</p>

      <H>Changes to your website</H>
      <p>DoctorFizz changes your website only after you approve each change. Review changes before approving them. Keep backups of your site.</p>

      <H>Acceptable use</H>
      <p>Do not misuse the service, try to break its security, overload it, or use it for unlawful purposes.</p>

      <H>Results</H>
      <p>Search and AI engines decide rankings and citations. We work to improve your visibility but cannot guarantee specific rankings, traffic or citations.</p>

      <H>Paid plans</H>
      <p>Paid access runs for the period shown on your plan or API key. We may suspend access that is unpaid or that breaks these terms.</p>

      <H>Liability</H>
      <p>The service is provided as is. To the extent the law allows, our total liability is limited to the amount you paid us in the 3 months before the claim, and we are not liable for indirect losses.</p>

      <H>Changes and contact</H>
      <p>We may update these terms and will show the new date here. Questions: <a href="mailto:info@itzfizz.com" style={{ color: "#C35328" }}>info@itzfizz.com</a></p>
    </LegalPage>
  );
}
