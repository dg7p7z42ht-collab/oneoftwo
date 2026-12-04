const OneOfTwoListings = (() => {
  const categories = Object.freeze({
    fashion: "Fashion & Shoes",
    jewellery: "Jewellery & Watches",
    home: "Home & Living",
    automotive: "Automotive",
    sports: "Sports & Outdoors",
    electronics: "Electronics",
    tools: "Tools & Hardware",
    toys: "Toys & Games",
    collectibles: "Collectibles & Sets",
    lost: "Lost & Found",
    parts: "Missing Parts"
  });
  const fields = "id, title, description, listing_type, category";
  const photoBatchSize = 50;
  const uuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
  const listingIdPattern = new RegExp(`^${uuid}$`);
  const signedPhotoPath = new RegExp(`^/storage/v1/object/sign/listing-images/photos/${uuid}\\.(jpg|png|webp)$`);

  function categoryName(category) {
    return Object.hasOwn(categories, category) ? categories[category] : null;
  }

  function typeLabel(type) {
    return type === "wanted" ? "Wanted" : "Available";
  }

  function legacyImageUrl(value) {
    if (!value) return null;
    try {
      const url = new URL(value);
      return url.protocol === "https:" ? url.href : null;
    } catch {
      return null;
    }
  }

  async function readMode(client) {
    const { data, error } = await client.rpc("oneoftwo_listing_photo_read_mode");
    // The compatibility reader also works before the migration adds this RPC.
    if (error?.code === "PGRST202") return "legacy";
    if (error || (data !== "legacy" && data !== "opaque")) {
      throw new Error("Unable to determine the photo read mode.");
    }
    return data;
  }

  async function loadLegacyBatch(client, ids, urls) {
    const { data, error } = await client.from("listings")
      .select("id, image_path, image_url")
      .eq("publication_status", "published")
      .in("id", ids);
    if (error) throw error;

    for (const row of data) urls.set(row.id, legacyImageUrl(row.image_url));
    const paths = [...new Set(data.map(row => row.image_path).filter(Boolean))];
    if (!paths.length) return;
    try {
      const { data: signed, error: signingError } = await client.storage
        .from("listing-images")
        .createSignedUrls(paths, 3600);
      if (signingError) throw signingError;
      const signedUrls = new Map(signed.filter(entry => entry.signedUrl)
        .map(entry => [entry.path, entry.signedUrl]));
      for (const row of data) {
        const signedUrl = signedUrls.get(row.image_path);
        if (signedUrl) urls.set(row.id, signedUrl);
      }
    } catch {
      console.warn("Unable to load some listing photos.");
    }
  }

  function signedPhotoUrl(value, projectOrigin) {
    if (typeof value !== "string") return null;
    try {
      const url = new URL(value);
      if (url.protocol === "https:" && url.origin === projectOrigin && !url.username && !url.password
        && !url.hash && signedPhotoPath.test(url.pathname)
        && url.searchParams.size === 1 && url.searchParams.get("token")) {
        return url.href;
      }
    } catch {
      return null;
    }
    return null;
  }

  function publicSignerUrl() {
    const configured = window.OneOfTwoPhotoSignerUrl;
    if (window.location.protocol === "file:" || typeof configured !== "string" ||
        !configured.startsWith("https://") || /[?#]/.test(configured)) return null;
    try {
      const url = new URL(configured);
      return url.pathname === "/listing-photo-urls" && !url.username && !url.password ? url.href : null;
    } catch {
      return null;
    }
  }

  async function loadOpaqueBatch(endpoint, ids, urls, projectOrigin) {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ listingIds: ids }),
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer"
    });
    if (response.status === 429) return false;
    if (!response.ok) throw new Error("Unable to load listing photos.");
    const data = await response.json();
    if (!Array.isArray(data?.photos) || data.photos.length > ids.length) throw new Error("Unable to load listing photos.");

    const requested = new Set(ids);
    for (const photo of data.photos) {
      if (!requested.has(photo?.id)) continue;
      const url = signedPhotoUrl(photo.url, projectOrigin);
      if (url) urls.set(photo.id, url);
    }
    return true;
  }

  async function imageUrls(client, listings) {
    const ids = [...new Set(listings.map(item => item.id))];
    const emptyUrls = () => new Map(ids.map(id => [id, null]));
    if (!ids.length) return emptyUrls();

    if (await readMode(client) === "legacy") {
      const urls = emptyUrls();
      try {
        for (let start = 0; start < ids.length; start += photoBatchSize) {
          await loadLegacyBatch(client, ids.slice(start, start + photoBatchSize), urls);
        }
        return urls;
      } catch (error) {
        // A cutover between the mode check and this query can revoke the legacy fields.
        // Discard any legacy results and retry only through the opaque signer.
        if (error?.code !== "42501" || await readMode(client) !== "opaque") throw error;
      }
    }

    const urls = emptyUrls();
    const endpoint = publicSignerUrl();
    if (!endpoint) return urls;
    const opaqueIds = ids.filter(id => typeof id === "string" && listingIdPattern.test(id));
    const projectOrigin = new URL(client.supabaseUrl).origin;
    for (let start = 0; start < opaqueIds.length; start += photoBatchSize) {
      if (!await loadOpaqueBatch(endpoint, opaqueIds.slice(start, start + photoBatchSize), urls, projectOrigin)) break;
    }
    return urls;
  }

  return { categoryName, fields, imageUrls, typeLabel };
})();
