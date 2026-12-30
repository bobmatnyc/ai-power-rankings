/** Shared AiPR identity. The masthead linework is decorative, never a score plot. */
export function AiPRMark({ className }: { className?: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 34 32" width="34" height="32" fill="currentColor" className={className}>
      <path d="M0 29 3 17H10L7 29ZM10 29 15 9H22L17 29ZM20 29 27 1H34L27 29Z" />
    </svg>
  );
}

export function AiPRBrand() {
  return <span className="aipr-brand"><AiPRMark />AiPR</span>;
}

export function MastheadLines() {
  return (
    <svg aria-hidden="true" className="aipr-lines" viewBox="0 0 500 190" preserveAspectRatio="none">
      {Array.from({ length: 19 }, (_, i) => (
        <path key={i} d={`M0 ${114+i*2} C160 ${162-i*7} 150 ${-100+i*6} 320 ${91+i*3} S470 ${48+i*3} 530 ${94+i*2}`} />
      ))}
    </svg>
  );
}
