import React from 'react';

interface SsoLogoProps {
  compact?: boolean;
  lightText?: boolean;
}

/**
 * SSO Cancer Hospitals official logo (powered by everhope ONCOLOGY).
 */
export const SsoLogo: React.FC<SsoLogoProps> = ({ compact = false, lightText = false }) => {
  return (
    <div
      className={`inline-flex items-center select-none shrink-0 ${
        lightText ? 'bg-white rounded-xl px-2.5 py-1.5' : ''
      }`}
    >
      <img
        src="/assets/aistudio/sso-logo.png"
        alt="SSO Cancer Hospitals powered by everhope ONCOLOGY"
        className={`${compact ? 'h-12' : 'h-16 sm:h-20'} w-auto object-contain block`}
        draggable={false}
      />
    </div>
  );
};

