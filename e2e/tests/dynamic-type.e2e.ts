import {execFileSync} from 'node:child_process';
import {expect, test} from 'e2e';
import {fetchState} from './support.ts';

test('largest Dynamic Type keeps the saved name and both deletion actions reachable', {platforms:['ios']}, async ({app,screen,request})=>{
  const simulator=process.env.MARVIN_IOS_DEVICE;
  const bundle=process.env.MARVIN_IOS_BUNDLE;
  if (!simulator || !/^[0-9a-f-]{36}$/i.test(simulator) || !bundle?.startsWith('app.marvin.verify.')) {
    throw new Error('Use make verify-ios with a disposable simulator');
  }
  const size=(...args:string[])=>execFileSync('xcrun',['simctl','ui',simulator,'content_size',...args],{encoding:'utf8'}).trim();
  const previous=size();
  const before=await fetchState(request);
  try {
    size('accessibility-extra-extra-extra-large');
    expect(size()).toBe('accessibility-extra-extra-extra-large');
    await app.open();
    const options=screen.getByTestId('options-marvin');
    await screen.scrollUntilVisible(options,{direction:'down'});
    await options.tap();
    const remove=screen.getByRole('button',{name:'Delete bot',exact:true});
    await screen.scrollUntilVisible(remove,{direction:'down'});
    await expect(remove).toBeVisible();
    await expect(screen.getByRole('button',{name:'Cancel',exact:true})).toBeVisible();
    await app.screenshot('large-type-menu');
    await remove.tap();
    const title=screen.getByText('Delete Marvin?',{exact:true});
    await expect(title).toBeVisible();
    await app.screenshot('large-type-warning');
    const cancel=screen.getByRole('button',{name:'Cancel',exact:true});
    const confirm=screen.getByRole('button',{name:'Delete',exact:true});
    await screen.scrollTo('bottom');
    await expect(confirm).toBeVisible();
    await expect(cancel).toBeVisible();
    const warning=screen.getByText('Deletion can’t be undone.',{exact:true});
    await expect(warning).toBeVisible();
    const line=await warning.boundingBox();
    const first=await cancel.boundingBox(), second=await confirm.boundingBox();
    if (!line || !first || !second) throw new Error('Missing deletion warning or actions');
    expect(line.y+line.height).toBeLessThanOrEqual(first.y);
    expect(first.height).toBeGreaterThanOrEqual(44);
    expect(second.height).toBeGreaterThanOrEqual(44);
    expect(second.height).toBeGreaterThanOrEqual(first.height-1);
    expect(second.y).toBeGreaterThanOrEqual(first.y+first.height);
    await app.screenshot('large-type-actions');
    await cancel.tap();
    await expect(confirm).toBeHidden();
    await expect(options).toBeVisible();
    expect((await fetchState(request)).bots).toEqual(before.bots);
  } finally {
    size(previous);
  }
});
