'use client';

import { useState } from 'react';
import { MentatClient } from '@mentat/sdk';
import { projectHomeHash } from '../workspace-nav';
import { MarketplaceBoard } from './marketplace';

export function MarketplaceClient({ canPublish, selfHosted }: { canPublish: boolean; selfHosted: boolean }) {
  const [client] = useState(() => new MentatClient());
  return <MarketplaceBoard client={client} canPublish={canPublish} selfHosted={selfHosted}
    openProject={id => window.location.assign(`/${projectHomeHash(id)}`)} />;
}
