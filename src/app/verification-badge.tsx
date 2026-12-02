import { verificationText } from '@/lib/prospecting/verification';
export function VerificationBadge({ company }: { company: { verificationStatus: string; verificationReasons: unknown } }) {
  const labels: Record<string, string> = { VERIFIED: 'Verificada', DOUBTFUL: 'Dudosa', REJECTED: 'Descartada', UNCHECKED: 'Sin verificar' };
  return <span className={`ml-2 badge ${company.verificationStatus === 'VERIFIED' ? 'badge-b' : 'badge-warning'}`} title={verificationText(company.verificationReasons)}>{labels[company.verificationStatus]}</span>;
}
