CREATE TABLE member_collections (
 id serial PRIMARY KEY,
 customer_id bigint NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
 title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 64),
 visibility text NOT NULL DEFAULT 'PRIVATE' CHECK (visibility IN ('PRIVATE','PUBLIC')),
 updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(customer_id,title)
);
CREATE INDEX public_member_collections ON member_collections(updated_at DESC) WHERE visibility='PUBLIC';
CREATE TABLE member_collection_items (
 collection_id integer NOT NULL REFERENCES member_collections(id) ON DELETE CASCADE,
 product_id bigint NOT NULL REFERENCES products(id) ON DELETE CASCADE,
 PRIMARY KEY(collection_id,product_id)
);
CREATE INDEX collection_product_lookup ON member_collection_items(product_id,collection_id);
CREATE TABLE member_collection_saves (
 collection_id integer NOT NULL REFERENCES member_collections(id) ON DELETE CASCADE,
 customer_id bigint NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
 PRIMARY KEY(collection_id,customer_id)
);
CREATE INDEX member_saves_by_customer ON member_collection_saves(customer_id);
