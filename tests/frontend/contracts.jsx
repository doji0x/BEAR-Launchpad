// Compile-only contracts: invalid uses must remain errors. An unused
// expected-error directive fails if a component regresses to permissive any.
import React from 'react';
import { Button } from '../../src/components/ui/button';
import { Input } from '../../src/components/ui/input';
import { Image } from '../../src/components/ui/image';
import { InputOTP, InputOTPSlot } from '../../src/components/ui/input-otp';
import { TabsTrigger } from '../../src/components/ui/tabs';
import { SheetContent } from '../../src/components/ui/sheet';
import { useCooldown } from '../../src/components/MfaParts';
import AuthLayout from '../../src/components/AuthLayout';
import { base44 } from '../../src/api/base44Client';

<Button ref={React.createRef()} variant="outline" size="sm" disabled onClick={event => event.currentTarget.focus()}>Save</Button>;
// @ts-expect-error Unsupported button variant.
<Button variant="danger">Save</Button>;
// @ts-expect-error Misspelled props must not be accepted.
<Button disabeld>Save</Button>;
// @ts-expect-error The ref must refer to a button.
<Button ref={/** @type {React.RefObject<HTMLInputElement>} */ (React.createRef())} />;
<Input type="file" onChange={event => event.currentTarget.files?.item(0)} />;
// @ts-expect-error Native input types are retained.
<Input disabled="yes" />;
<Image src="https://example.com/art.png" fittingType="fit" originWidth={100} />;
// @ts-expect-error Only the supported transform modes are valid.
<Image fittingType="stretch" />;
<InputOTP maxLength={6}><InputOTPSlot index={0} /></InputOTP>;
<InputOTP maxLength={6} render={({ slots }) => slots[0].char} />;
// @ts-expect-error The upstream maxLength requirement is retained.
<InputOTP><InputOTPSlot index={0} /></InputOTP>;
// @ts-expect-error Choose children or a render function, not both.
<InputOTP maxLength={6} render={() => null}><span /></InputOTP>;
// @ts-expect-error Tabs require a value.
<TabsTrigger>Details</TabsTrigger>;
<TabsTrigger value="details">Details</TabsTrigger>;
<SheetContent side="left">Menu</SheetContent>;
// @ts-expect-error Invalid sheet position.
<SheetContent side="middle" />;
<AuthLayout icon="span" title="Sign in" />;

function CooldownContract() {
  const [seconds, setSeconds] = useCooldown();
  setSeconds(seconds + 1);
  // @ts-expect-error The cooldown setter only accepts numbers.
  setSeconds('60');
  return null;
}
<CooldownContract />;

base44.integrations.Core.UploadPublicFile({ file: new File([], 'art.png') });
// @ts-expect-error A URL string is not an upload File.
base44.integrations.Core.UploadPublicFile({ file: 'https://example.com/art.png' });
window.phantom?.solana?.connect({ onlyIfTrusted: true });
// @ts-expect-error A provider connection is not a signing request.
window.phantom?.solana?.connect({ sign: true });
