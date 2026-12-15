/**
 * Values the store owner may edit.
 * Only keys marked public:true are returned to the storefront.
 * Keep prices numeric and validate them before publishing.
 */
export const storeSchema = {
  "store.name": {
    type: "string",
    label: "Store name",
    description: "The name displayed in your storefront header and browser title.",
    placeholder: "Example: Atlas Market",
    default: "Atlas Market",
    maxLength: 80,
    public: true
  },
  "store.tagline": {
    type: "string",
    label: "Store tagline",
    description: "A short sentence that introduces your store.",
    placeholder: "Useful things, thoughtfully selected.",
    default: "Useful things, thoughtfully selected.",
    maxLength: 160,
    public: true
  },
  "store.currency": {
    type: "string",
    label: "Currency code",
    description: "Use a 3-letter uppercase ISO currency code, such as USD or MAD.",
    placeholder: "USD",
    default: "USD",
    maxLength: 3,
    public: true,
    validate: (value) => /^[A-Z]{3}$/.test(value) || "Currency must be a 3-letter ISO code."
  },
  "store.announcement": {
    type: "string",
    label: "Announcement banner",
    description: "The short promotional message shown near the top of the storefront.",
    placeholder: "Free shipping on orders over $50.",
    default: "Free shipping on orders over $50.",
    maxLength: 180,
    public: true
  },
  "products.catalog": {
    type: "array",
    editor: "products",
    group: "Products",
    label: "Product catalog",
    description: "Add, edit, or remove products. Product IDs must be unique lowercase slugs; prices are numeric.",
    default: [
      {
        "id": "canvas-bag",
        "name": "Everyday Canvas Bag",
        "description": "A durable everyday carry-all.",
        "price": 24
      },
      {
        "id": "ceramic-mug",
        "name": "Handmade Ceramic Mug",
        "description": "A simple mug for your daily coffee.",
        "price": 18
      }
    ],
    public: true,
    validate: (items) => {
      if (!Array.isArray(items)) return "The product catalog must be an array.";
      if (items.length > 100) return "The catalog cannot contain more than 100 products.";
      const ids = new Set();
      const allowedKeys = new Set(["id", "name", "description", "price", "imageUrl"]);
      for (const item of items) {
        if (!item || typeof item !== "object" || Array.isArray(item)) return "Each product must be an object.";
        if (Object.keys(item).some((key) => !allowedKeys.has(key))) return "Products contain unsupported fields.";
        if (typeof item.id !== "string" || !/^[a-z0-9-]{1,64}$/.test(item.id)) return "Each product needs a safe id.";
        if (ids.has(item.id)) return "Product ids must be unique.";
        ids.add(item.id);
        if (typeof item.name !== "string" || item.name.trim().length < 1 || item.name.length > 100) return "Product names must contain 1-100 characters and cannot be blank.";
        if (typeof item.description !== "string" || item.description.length > 500) return "Product descriptions must be at most 500 characters.";
        if (typeof item.price !== "number" || !Number.isFinite(item.price) || item.price < 0 || item.price > 1000000) return "Product prices must be between 0 and 1,000,000.";
        if (item.imageUrl !== undefined) {
          if (typeof item.imageUrl !== "string" || item.imageUrl.length > 2048 || item.imageUrl !== item.imageUrl.trim()) return "Product image URLs must be trimmed strings of at most 2,048 characters.";
          if (item.imageUrl.startsWith("/media/")) {
            if (!/^[/]media[/][0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}[.](?:jpg|png|gif|webp)$/i.test(item.imageUrl)) return "Product image URLs must use a valid local media path.";
          } else {
            try {
              const imageUrl = new URL(item.imageUrl);
              if (imageUrl.protocol !== "https:" || imageUrl.username || imageUrl.password) return "Product image URLs must use HTTPS and cannot contain credentials.";
            } catch {
              return "Product image URLs must be valid absolute HTTPS URLs or local uploaded image paths.";
            }
          }
        }
      }
      return true;
    }
  }
};
