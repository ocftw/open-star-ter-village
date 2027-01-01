/** Icon tile and bilingual title at the top of a lobby card. */
export default function CardHeading({
  icon,
  iconBackground,
  zh,
  en,
}: {
  icon: string;
  iconBackground: string;
  zh: string;
  en: string;
}) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
      <div
        aria-hidden
        style={{
          width: 36,
          height: 36,
          borderRadius: 12,
          background: iconBackground,
          color: 'white',
          display: 'grid',
          placeItems: 'center',
          border: '2px solid var(--ink)',
          boxShadow: '0 2px 0 var(--ink)',
          fontSize: 20,
          fontWeight: 800,
          flexShrink: 0,
        }}
      >
        {icon}
      </div>
      <h2 style={{ display: 'flex', flexDirection: 'column', gap: 2, fontSize: 16, fontWeight: 800 }}>
        {zh} <span className="en-cap">{en}</span>
      </h2>
    </div>
  );
}
