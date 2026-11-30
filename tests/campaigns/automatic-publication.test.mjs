import test from 'node:test';
import assert from 'node:assert/strict';
import {setup,fakeMeta,admin,profile,preparation} from './publication.fixture.mjs';
import {load} from './load.mjs';
const {metaPublicationProfileSchema}=load('src/lib/campaigns/publication-contracts.ts');
const {publishPaused}=load('src/lib/server/campaign-publication.ts');

// Derived from the observed C3 ad-set controls; all identities/media below remain local fixtures.
export const automaticProfile={...profile,instagramUserId:'222222222',customEventType:'CONTENT_VIEW',smartPseEnabled:false,
  audience:{...profile.audience,ageMin:25,advantageAudience:true,geoLocationTypes:['frequently_in','home','recent'],
    excludedAudienceIds:['23860669544430335'],individualSettings:{age:1,gender:1},userAgeUnknown:false,brandSafetyContentFilterLevels:['FACEBOOK_RELAXED']},
  placementMode:'automatic',placements:[],automaticPlacements:{acceptProviderCropping:true,renderingReviewRef:'Fixture approver reviewed automatic delivery and provider cropping; no live approval.',
    static:{defaultFormat:'feed45',overrides:[
      {platform:'facebook',positions:['feed','marketplace','biz_disco_feed','facebook_reels_overlay','profile_feed','notification'],format:'square'},
      {platform:'instagram',positions:['stream','explore_home','profile_feed'],format:'square'},
      {platform:'threads',positions:['threads_stream'],format:'square'}],previewFormats:['MOBILE_FEED_STANDARD','INSTAGRAM_STANDARD','MARKETPLACE_MOBILE']},
    motion:{defaultFormat:'feed45',overrides:[],previewFormats:['MOBILE_FEED_STANDARD','INSTAGRAM_STANDARD']}}};

test('unbounded automatic placements cannot be saved even with cropping acceptance and preview evidence', async () => {
  assert.equal(metaPublicationProfileSchema.safeParse(automaticProfile).success, false);
  const env=await setup();try {
    await assert.rejects(env.send(admin,3,'reject-auto-profile',{type:'save_publication_profile',profile:automaticProfile}), /Automatic placements are blocked/);
  }finally{await env.db.close();}
});

test('an old automatic profile cannot reuse an existing publication authorization', async () => {
  const env=await setup();try {
    const a=await env.authorize(),meta=fakeMeta();
    const saved=(await env.client.from('campaign_records').select('state').eq('id',env.id).maybeSingle()).data.state;
    saved.publicationProfile=automaticProfile;
    await env.db.query('update campaign_records set state=$1 where id=$2',[saved,env.id]);
    const out=await publishPaused(env.client,env.id,a.authorization.id,{graph:meta.graph,maxEffects:20});
    assert.equal(out.status,'blocked');assert.match(out.detail,/Automatic placements are blocked/);
    assert.equal(meta.writes().length,0);
  }finally{await env.db.close();}
});
