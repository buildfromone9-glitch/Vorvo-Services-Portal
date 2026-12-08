# Social Studio: connecting YouTube, Instagram and TikTok

Studio lives at https://www.vorvoservices.com/studio (admin login). Each network needs a free developer app that you own, so the posts come from your app and not from a third party. You only do this once per network.

After you create each app, add its keys in Vercel. Go to Project **texas-surplus-portal → Settings → Environment Variables**, add them for **Production**, then redeploy (an empty commit works). The network's **Connect** button in Studio → Channels then turns on.

| Network | Vercel variables | Redirect URI to register |
|---|---|---|
| YouTube | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | `https://www.vorvoservices.com/api/social/oauth/youtube` |
| Instagram | `INSTAGRAM_APP_ID`, `INSTAGRAM_APP_SECRET` | `https://www.vorvoservices.com/api/social/oauth/instagram` |
| TikTok | `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET` | `https://www.vorvoservices.com/api/social/oauth/tiktok` |

Each app also asks for a privacy policy and terms URL. Use the site's legal pages.

---

## YouTube (Google Cloud), about 15 minutes
1. Go to https://console.cloud.google.com and create a project, for example "Vorvo Studio".
2. Open **APIs & Services → Library**, search for **YouTube Data API v3**, and click **Enable**.
3. Open **APIs & Services → OAuth consent screen** (also called Google Auth Platform):
   - User type: **External**. Fill in the app name, support email and developer email.
   - Scopes: add `.../auth/youtube.upload` and `.../auth/youtube.readonly`.
   - **Publish the app** (Audience → Publish app → "In production"). While the app is in "Testing", Google expires the login every 7 days. Because the app isn't verified, you'll see a "Google hasn't verified this app" warning when you connect. Click **Advanced → Go to app**. That's fine for your own channel.
4. Open **Credentials → Create credentials → OAuth client ID → Web application**. Under Authorized redirect URIs, add the YouTube URI from the table above. Copy the Client ID and Client secret into Vercel.
5. **Uploads stay private until Google audits the app.** Google locks videos uploaded through an API project that hasn't been audited to Private. To make them public, submit the free **YouTube API Services audit** form: https://support.google.com/youtube/contact/yt_api_form. Until it's approved, you can switch each video to Public in YouTube Studio.
6. Free quota: about 6 uploads a day (each upload uses 1,600 of 10,000 daily units).

## Instagram (Meta), about 15 minutes
Requirement: the Instagram account must be **Business or Creator**. In the app, go to Settings → Account type and tools → Switch to professional account. No Facebook Page is needed.
1. Go to https://developers.facebook.com/apps → **Create app** → use case **"Manage messaging & content on Instagram"** (or type: Business → add the **Instagram** product).
2. Open **Instagram → API setup with Instagram login**:
   - Under "Set up Instagram business login", add the Instagram redirect URI from the table above.
   - Copy the **Instagram app ID** and **Instagram app secret** into Vercel. Use the Instagram ones, not the Facebook app ID.
3. Open **App roles → Roles → Add people → Instagram Tester** and add your Instagram account. Then, in Instagram, go to Settings → Website permissions → Apps and websites → **Tester invites**, and accept.
4. Your own (tester) account works while the app is in Development mode, so no App Review is needed.
5. Limits: 100 posts a day. Photos post as feed posts or carousels (up to 10 images), and a video posts as a Reel.

## TikTok, about 15 minutes, plus waiting for TikTok's review
1. Go to https://developers.tiktok.com → **Manage apps → Connect an app**. Fill in the app name, icon, category, description, terms URL and privacy URL.
2. Add products: **Login Kit** and **Content Posting API**.
   - Login Kit redirect URI: the TikTok URI from the table above.
   - Scopes: `user.info.basic`, `video.upload`.
3. Copy the **Client key** and **Client secret** into Vercel.
4. Submit the app for review. TikTok usually responds in a few days, and you may need a short screen recording of Studio.
5. How posting works:
   - **Default (drafts):** Studio sends the video to your TikTok inbox. The TikTok app notifies you, and you open it, pick a sound if you want, and tap Post. Studio shows it under "Needs action" until you click "Posted ✓".
   - **Fully automatic:** in the Content Posting API settings, also enable **Direct Post** and the `video.publish` scope, and get it approved in TikTok's audit. Then set Vercel variable `TIKTOK_DIRECT_POST=1`, redeploy, and reconnect TikTok in Studio.

---

## File limits
- Videos: one per post, MP4/MOV/WebM, under 50 MB (Supabase free-tier upload limit). Vertical 9:16 works best for Reels, Shorts and TikTok.
- Photos: up to 10 per post. Studio converts them to JPEG under 1 MB automatically.
- For YouTube, the **first line** of the post is the video title (100 characters max) and the whole post is the description.

## Reminder channels and email alerts (current setup for Instagram and TikTok)
Until Meta and TikTok approve the apps above, Instagram (@amonnhydro) and TikTok (@hydronico) are **Reminder only** channels (Studio → Channels → Reminder only). At post time Studio:
- emails the address in **Settings → Email reminders to** (default buildfromone9@gmail.com) with a Download button for each file and the caption. It sends through Resend using the `RESEND_KEY` Vercel variable, from noreply@vorvoservices.com.
- lists the post under **Needs action** with Download and Copy caption buttons. Click "Posted to … ✓" when it's up.

Settings → **Send test email** checks that delivery works. Once a network's real app is approved, connect it under YouTube / Instagram / TikTok and remove its reminder channel.

## How posting runs
GitHub Actions (`.github/workflows/social-scheduler.yml`) calls `/api/social?a=tick` about every 5 minutes, using `SOCIAL_CRON_SECRET`. That call also keeps the free Supabase project from pausing.
